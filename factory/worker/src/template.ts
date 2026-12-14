/**
 * What the deployer checks in each stack's template before it runs the CDK CLI (add-release-checks
 * design, decisions 1 to 5; ADR 0018). `test` and `prod` share an account, so a template written by
 * an agent must not reach the other environment or open the account, whether or not the reviewer
 * saw it. Every rule is an allow list: it names what may be there and refuses the rest, a value it
 * cannot resolve included.
 *
 * `checkTemplate` is a pure function of the parsed template and the target's lists for the
 * environment being deployed. The other lists below hold for any CDK target.
 */

/** The rules a template can break. */
export type TemplateRule = "resource-type" | "parameter" | "reference" | "trust" | "access";

/** Where the template is deployed, and what the target lets it hold there. */
export interface TemplateEnvironment {
  account: string;
  region: string;
  resourceTypes: readonly string[];
  /** The SSM parameters it may read. */
  parameters: readonly string[];
}

export interface TemplateRefusal {
  rule: TemplateRule;
  /** Names the resource or parameter. */
  detail: string;
}

/** The CDK's own parameter: the version of the target account's bootstrap stack. */
const BOOTSTRAP_VERSION = "/cdk-bootstrap/hnb659fds/version";
const SSM_VALUE = "AWS::SSM::Parameter::Value<String>";

/** A template's sections. `Transform` runs a macro, which could add anything after this check. */
const SECTIONS: ReadonlySet<string> = new Set(["AWSTemplateFormatVersion", "Description", "Metadata", "Parameters", "Rules", "Mappings", "Conditions", "Resources", "Outputs"]);

/** Functions that bring in nothing from outside the template; not `Fn::ImportValue`, nor `Fn::Transform`. */
const FUNCTIONS: ReadonlySet<string> = new Set(
  ["And", "Base64", "Cidr", "Contains", "Equals", "FindInMap", "GetAtt", "GetAZs", "If", "Join", "Not", "Or", "Select", "Split", "Sub"].map((name) => `Fn::${name}`),
);

const DYNAMIC_REFERENCE = "{{resolve:";
/** A policy written as text, whose statements the check would not see. */
const POLICY_TEXT = /"Effect"\s*:/i;

/** The only AWS managed policy a role may attach: writing its own logs. */
const BASIC_EXECUTION_POLICY = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole";
/** The only actions allowed on `*`, which is what the CDK's bucket deployment asks for. In lower case, since IAM ignores it. */
const ANY_RESOURCE_ACTIONS: ReadonlySet<string> = new Set(["cloudfront:createinvalidation", "cloudfront:getinvalidation"]);
/** The CDK's asset bucket, with its default bootstrap qualifier. */
const assetBucket = (environment: TemplateEnvironment): string => `arn:aws:s3:::cdk-hnb659fds-assets-${environment.account}-${environment.region}`;
const SERVICE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.amazonaws\.com$/;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A template's text in a refusal, which is posted on the issue: a short code span, so it mentions and formats nothing. */
const code = (text: string): string => `\`${text.replace(/[`\r\n]/g, " ").slice(0, 300)}\``;

class Refused extends Error {
  readonly refusal: TemplateRefusal;

  constructor(rule: TemplateRule, detail: string) {
    super(detail);
    this.refusal = { rule, detail };
  }
}

/** Why a template may not be deployed, or undefined if it may. */
export function checkTemplate(template: Json, environment: TemplateEnvironment): TemplateRefusal | undefined {
  try {
    checkTypes(template, environment);
    checkParameters(template, environment);
    checkReferences(template, environment);
    checkPolicies(template, environment);
    return undefined;
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
}

function checkTypes(template: Json, environment: TemplateEnvironment): void {
  for (const [id, resource] of section(template, "Resources", "resource-type")) {
    const type = isObject(resource) ? resource["Type"] : undefined;
    if (typeof type !== "string") throw new Refused("resource-type", `resource ${code(id)} has no type`);
    if (!environment.resourceTypes.includes(type)) throw new Refused("resource-type", `resource ${code(id)} has the type ${code(type)}, which the target does not list`);
  }
}

function checkParameters(template: Json, environment: TemplateEnvironment): void {
  for (const [id, parameter] of section(template, "Parameters", "parameter")) {
    const { Type: type, Default: name } = isObject(parameter) ? parameter : {};
    if (type !== SSM_VALUE) throw new Refused("parameter", `parameter ${code(id)} has the type ${code(String(type))}; only ${SSM_VALUE} is allowed`);
    if (typeof name !== "string") throw new Refused("parameter", `parameter ${code(id)} names no SSM parameter`);
    if (name !== BOOTSTRAP_VERSION && !environment.parameters.includes(name)) {
      throw new Refused("parameter", `parameter ${code(id)} reads ${code(name)}, which the target does not list for this environment`);
    }
  }
}

/** Refuses what could bring a value in past the parameters: a macro, an import, an unknown function or a dynamic reference. */
function checkReferences(template: Json, environment: TemplateEnvironment): void {
  const resolve = resolver(template, environment);
  for (const [name, content] of Object.entries(template)) {
    if (!SECTIONS.has(name)) throw new Refused("reference", `the template has the section ${code(name)}, which is not allowed`);
    for (const [id, entry] of isObject(content) ? Object.entries(content) : [["", content] as const]) {
      const where = name === "Resources" ? `resource ${code(id)}` : `${name} ${code(id)}`;
      walk(entry, (value) => {
        if (isObject(value)) {
          const unknown = Object.keys(value).find((key) => key.startsWith("Fn::") && !FUNCTIONS.has(key));
          if (unknown !== undefined) throw new Refused("reference", `${where} uses ${code(unknown)}, which is not allowed`);
        }
        if (typeof value !== "string" && !(isObject(value) && ("Fn::Join" in value || "Fn::Sub" in value))) return;
        const text = resolve(value);
        // A text with a part that cannot be resolved may be a dynamic reference once it is.
        if (text.includes(DYNAMIC_REFERENCE) || (text.includes(UNRESOLVED) && text.includes("{{"))) throw new Refused("reference", `${where} holds a dynamic reference`);
        if (POLICY_TEXT.test(text)) throw new Refused("access", `${where} holds a policy as text, which cannot be checked`);
      });
    }
  }
}

/**
 * Who the template lets in, and what it lets its roles reach (decision 5). A policy statement is
 * any object with an effect and an action, wherever it is in a resource, so a policy of a new kind
 * is covered too. One that denies passes; an effect that is not plainly `Deny` counts as allowing.
 */
function checkPolicies(template: Json, environment: TemplateEnvironment): void {
  const resolve = resolver(template, environment);
  const resources = new Map(section(template, "Resources", "resource-type"));
  const typeOf = (id: string | undefined): unknown => {
    const resource = id === undefined ? undefined : resources.get(id);
    return isObject(resource) ? resource["Type"] : undefined;
  };
  /** The type of the template's own resource that the value is exactly, with no suffix. */
  const ownType = (value: unknown): unknown => typeOf(OWN.exec(resolve(value))?.[1]);
  const show = (value: unknown): string => {
    if (value === undefined) return "nothing";
    const text = resolve(value);
    return code(text.includes(UNRESOLVED) ? JSON.stringify(value) : text.replace(MARKED, "<$1>"));
  };

  const checkPrincipal = (where: string, principal: unknown, trust: boolean): void => {
    const allowed = (kind: string, value: unknown): boolean => (kind === "Service" ? SERVICE.test(resolve(value)) : kind === "AWS" && !trust && ownType(value) === "AWS::IAM::Role");
    const entries = isObject(principal) ? Object.entries(principal).flatMap(([kind, values]) => list(values).map((value) => [kind, value] as const)) : [["", principal] as const];
    if (entries.length === 0) throw new Refused("trust", `${where} allows no principal it names`);
    for (const [kind, value] of entries) {
      if (!allowed(kind, value)) {
        throw new Refused("trust", `${where} allows the principal ${kind === "" ? "" : `${kind} `}${show(value)}, which is not an AWS service${trust ? "" : " or a role of the template"}`);
      }
    }
  };

  const checkStatement = (where: string, statement: Json, trust: boolean): void => {
    if (statement["effect"] === "Deny") return;
    for (const [field, rule] of [["NotPrincipal", "trust"], ["NotAction", "access"], ["NotResource", "access"]] as const) {
      if (statement[field.toLowerCase()] !== undefined) throw new Refused(rule, `${where} allows with ${field}, which allows everything it does not name`);
    }
    if (statement["principal"] !== undefined) checkPrincipal(where, statement["principal"], trust);
    else if (trust) throw new Refused("trust", `${where} has a trust policy that names no principal`);
    // A trust policy is about its role, and so a resource's own policy may name no resource.
    if (trust || (statement["resource"] === undefined && statement["principal"] !== undefined)) return;

    const actions = list(statement["action"]);
    const anyResource = actions.length > 0 && actions.every((action) => ANY_RESOURCE_ACTIONS.has(resolve(action).toLowerCase()));
    const assets = assetBucket(environment);
    const reached = list(statement["resource"]);
    if (reached.length === 0) throw new Refused("access", `${where} allows ${actions.map(show).join(", ")} and names no resource`);
    for (const resource of reached) {
      const text = resolve(resource);
      const own = !text.includes(UNRESOLVED) && (OWN_OR_BELOW.test(text) || text === assets || text.startsWith(`${assets}/`));
      if (!own && !(text === "*" && anyResource)) {
        throw new Refused("access", `${where} allows ${actions.map(show).join(", ")} on ${show(resource)}, which is not a resource of the template or a listed parameter's value`);
      }
    }
  };

  for (const [id, resource] of resources) {
    const type = String(typeOf(id));
    const properties = isObject(resource) && isObject(resource["Properties"]) ? resource["Properties"] : {};
    const trustPolicy = new Set<unknown>();
    walk(properties["AssumeRolePolicyDocument"], (value) => trustPolicy.add(value));
    const where = `resource ${code(id)} (${type})`;

    walk(resource, (value) => {
      if (!isObject(value)) return;
      const statement = Object.fromEntries(Object.entries(value).map(([key, content]) => [key.toLowerCase(), content]));
      if (statement["effect"] === undefined || (statement["action"] === undefined && statement["notaction"] === undefined)) return;
      checkStatement(where, statement, trustPolicy.has(value));
    });

    if (/^AWS::Lambda::\w*Permission$/.test(type)) {
      const principal = properties["Principal"];
      if (!SERVICE.test(resolve(principal)) && ownType(principal) !== "AWS::IAM::Role") {
        throw new Refused("trust", `${where} allows the principal ${show(principal)}, which is not an AWS service or a role of the template`);
      }
    }
    for (const policy of list(properties["ManagedPolicyArns"])) {
      if (resolve(policy) !== BASIC_EXECUTION_POLICY && ownType(policy) !== "AWS::IAM::ManagedPolicy") throw new Refused("access", `${where} attaches the managed policy ${show(policy)}, which is not allowed`);
    }
    // What an IAM policy is attached to; a role's own RoleName is only its name.
    if (type.startsWith("AWS::IAM::") && type !== "AWS::IAM::Role") {
      for (const role of [...list(properties["Roles"]), ...list(properties["RoleName"])]) {
        if (ownType(role) !== "AWS::IAM::Role") throw new Refused("access", `${where} is attached to the role ${show(role)}, which is not a role of the template`);
      }
      for (const field of ["Users", "Groups", "UserName", "GroupName"]) {
        if (list(properties[field]).length > 0) throw new Refused("access", `${where} is attached to ${field}; only roles of the template are allowed`);
      }
    }
  }
}

/** A property that may be one value or a list of them; none if it is absent. */
function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** A section's entries; none if the template has no such section. */
function section(template: Json, name: string, rule: TemplateRule): [string, unknown][] {
  const content = template[name];
  if (content === undefined) return [];
  if (!isObject(content)) throw new Refused(rule, `the template's ${name} is not an object`);
  return Object.entries(content);
}

/** Calls `visit` with the value and everything in it. */
function walk(value: unknown, visit: (value: unknown) => void): void {
  visit(value);
  if (Array.isArray(value)) for (const item of value) walk(item, visit);
  else if (isObject(value)) for (const item of Object.values(value)) walk(item, visit);
}

// ---------------------------------------------------------------------------------------------
// Resolving values (decision 4)

/** Stands in a resolved text for what the check cannot resolve. */
const UNRESOLVED = "\u0001";
/** Encloses, in a resolved text, the id of the template's own resource or parameter that the value is. */
const MARK = "\u0000";
const MARKED = new RegExp(`${MARK}([^${MARK}]+)${MARK}`, "g");
const OWN = new RegExp(`^${MARK}([^${MARK}]+)${MARK}$`);
/** The template's own resource or parameter value, or something below it, such as a bucket's objects. */
const OWN_OR_BELOW = new RegExp(`^${MARK}[^${MARK}]+${MARK}([/:].*)?$`, "s");

/**
 * Turns a template's value into text. A pseudo parameter becomes its real value; a `Ref` or
 * `Fn::GetAtt` of a resource of the template, or a `Ref` of a parameter, the marked id;
 * `Fn::Join` and `Fn::Sub` are put together from their parts. Anything else is UNRESOLVED, and so
 * is an attribute of a custom resource: its handler answers whatever it likes.
 */
function resolver(template: Json, environment: TemplateEnvironment): (value: unknown) => string {
  const pseudo = new Map([
    ["AWS::AccountId", environment.account],
    ["AWS::Partition", "aws"],
    ["AWS::Region", environment.region],
    ["AWS::URLSuffix", "amazonaws.com"],
  ]);
  const resources = new Map(section(template, "Resources", "resource-type"));
  const parameters = new Map(section(template, "Parameters", "parameter"));

  const own = (id: string): string => {
    const resource = resources.get(id);
    const type = isObject(resource) ? String(resource["Type"]) : "";
    return resource === undefined || type.startsWith("Custom::") || type === "AWS::CloudFormation::CustomResource" ? UNRESOLVED : MARK + id + MARK;
  };
  const ref = (name: string): string => pseudo.get(name) ?? (parameters.has(name) ? MARK + name + MARK : own(name));

  const resolve = (value: unknown): string => {
    if (typeof value === "string") return value.replaceAll(MARK, UNRESOLVED);
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (!isObject(value) || Object.keys(value).length !== 1) return UNRESOLVED;
    if (typeof value["Ref"] === "string") return ref(value["Ref"]);

    const attribute = value["Fn::GetAtt"];
    if (typeof attribute === "string") return own(attribute.split(".")[0] ?? "");
    if (Array.isArray(attribute)) return own(String(attribute[0]));

    const join = value["Fn::Join"];
    if (Array.isArray(join) && typeof join[0] === "string" && Array.isArray(join[1])) return join[1].map(resolve).join(resolve(join[0]));

    const sub = value["Fn::Sub"];
    const [text, variables] = Array.isArray(sub) ? (sub as unknown[]) : [sub];
    if (typeof text !== "string") return UNRESOLVED;
    return resolve(text).replace(/\$\{([^}]*)\}/g, (_match, name: string) => {
      if (name.startsWith("!")) return `\${${name.slice(1)}}`;
      if (isObject(variables) && Object.hasOwn(variables, name)) return resolve(variables[name]);
      return name.includes(".") ? own(name.split(".")[0] ?? "") : ref(name);
    });
  };
  return resolve;
}
