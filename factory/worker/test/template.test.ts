// `checkTemplate` (add-release-checks tasks 1.3 and 1.4; design.md, decisions 1 to 5): vocab's two
// real templates pass (fixtures/vocab-templates/README.md), and every other case adds one
// violation to a copy of the test template.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testTarget } from "@ceh/factory-target/testing";
import { describe, expect, it } from "vitest";
import { checkTemplate, type TemplateEnvironment } from "../src/template.ts";

type Json = Record<string, unknown>;
interface Template extends Json {
  Parameters: Record<string, Json>;
  Resources: Record<string, { Type: string; Properties: Json }>;
  Outputs: Record<string, Json>;
}

const { account, region, resourceTypes, test, prod } = testTarget().environments;
const TEST: TemplateEnvironment = { account, region, resourceTypes, parameters: test.parameters };
const PROD: TemplateEnvironment = { account, region, resourceTypes, parameters: prod.parameters };

const raw = (name: "test" | "prod"): string => readFileSync(join(import.meta.dirname, `fixtures/vocab-templates/VocabApp-${name}.template.json`), "utf8");
const template = (name: "test" | "prod" = "test"): Template => JSON.parse(raw(name)) as Template;

// Resources of the test template.
const BUCKET = "WebBucketE51352C0";
const HEALTH = "ApiHealthFunction73BAB935";
const HEALTH_ROLE = "ApiHealthFunctionServiceRole397A2AEE";
const MIGRATIONS = Object.entries(template().Resources).find(([, resource]) => resource.Type === "Custom::Migrations")?.[0] ?? "";
const CLUSTER = Object.entries(template().Parameters).find(([, parameter]) => parameter["Default"] === "/vocab/base/cluster-arn")?.[0] ?? "";

/** The refusal of the test template with `resources` added. */
function withResources(resources: Record<string, Json>): { rule: string; detail: string } | undefined {
  const value = template();
  Object.assign(value.Resources, resources);
  return checkTemplate(value, TEST);
}

/** The test template with an environment variable of the health function set to `value`. */
function withVariable(value: unknown): Template {
  const changed = template();
  const fn = changed.Resources[HEALTH];
  if (fn === undefined) throw new Error("no health function");
  fn.Properties["Environment"] = { Variables: { EXTRA: value } };
  return changed;
}

describe("vocab's templates", () => {
  it("pass, each against its own environment's lists", () => {
    expect(checkTemplate(template("test"), TEST)).toBeUndefined();
    expect(checkTemplate(template("prod"), PROD)).toBeUndefined();
  });

  it("are refused against the other environment's lists", () => {
    expect(checkTemplate(template("prod"), TEST)).toMatchObject({ rule: "parameter", detail: expect.stringContaining("/vocab/base/prod/database-secret-arn") as string });
    expect(checkTemplate(template("test"), PROD)).toMatchObject({ rule: "parameter", detail: expect.stringContaining("/vocab/base/test/database-secret-arn") as string });
  });

  // Types and parameters listed ahead of the vocab change that will use them (CLAUDE.md: extend the
  // lists and deploy before such an issue runs). Drop each one when the templates here are
  // regenerated with it in them.
  const ahead: { readonly types: readonly string[] } & Readonly<Record<"test" | "prod", readonly string[]>> = {
    types: ["AWS::Lambda::EventSourceMapping", "AWS::SQS::Queue"],
    test: [],
    prod: [],
  };

  it("use every listed type and parameter, so the lists hold nothing spare", () => {
    const used = [template("test"), template("prod")].flatMap((value) => Object.values(value.Resources).map((resource) => resource.Type));
    expect([...new Set([...used, ...ahead.types])].sort()).toEqual([...resourceTypes].sort());
    for (const [name, environment] of [["test", TEST], ["prod", PROD]] as const) {
      const names = Object.values(template(name).Parameters).map((parameter) => parameter["Default"]);
      const used = names.filter((value) => value !== "/cdk-bootstrap/hnb659fds/version");
      expect([...used, ...ahead[name].filter((value) => !used.includes(value))].sort()).toEqual([...environment.parameters].sort());
    }
  });

  it("hold no email address and no credential: this repository is public", () => {
    for (const name of ["test", "prod"] as const) {
      expect(raw(name)).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/);
      expect(raw(name)).not.toMatch(/\b(AKIA|ASIA)[A-Z0-9]{16}\b|-----BEGIN|\bgh[pousr]_|\bsk-/);
    }
  });
});

describe("resource types", () => {
  it("Scenario: Unlisted resource type is refused", () => {
    const refusal = withResources({ Intruder: { Type: "AWS::IAM::User", Properties: {} } });
    expect(refusal?.rule).toBe("resource-type");
    expect(refusal?.detail).toContain("Intruder");
    expect(refusal?.detail).toContain("AWS::IAM::User");
  });

  it.each(["Custom::Other", "AWS::CloudFormation::CustomResource", "AWS::CloudFormation::Stack", "aws::iam::role"])("refuses %s too", (type) => {
    expect(withResources({ Intruder: { Type: type, Properties: {} } })).toMatchObject({ rule: "resource-type", detail: expect.stringContaining(type) as string });
  });

  it("refuses a resource with no type, and resources that are no object", () => {
    expect(withResources({ Intruder: { Properties: {} } })).toMatchObject({ rule: "resource-type", detail: expect.stringContaining("Intruder") as string });
    expect(checkTemplate({ ...template(), Resources: [] }, TEST)?.rule).toBe("resource-type");
  });
});

describe("parameters", () => {
  const withParameter = (parameter: Json) => {
    const value = template();
    value.Parameters["Extra"] = parameter;
    return checkTemplate(value, TEST);
  };

  it("Scenario: Other environment's secret is refused", () => {
    const refusal = withParameter({ Type: "AWS::SSM::Parameter::Value<String>", Default: "/vocab/base/prod/database-secret-arn" });
    expect(refusal?.rule).toBe("parameter");
    expect(refusal?.detail).toContain("/vocab/base/prod/database-secret-arn");
  });

  it.each([
    ["a plain string", { Type: "String", Default: "/vocab/base/cluster-arn" }],
    ["a list of SSM values", { Type: "AWS::SSM::Parameter::Value<List<String>>", Default: "/vocab/base/cluster-arn" }],
    ["an SSM parameter's name", { Type: "AWS::SSM::Parameter::Name", Default: "/vocab/base/cluster-arn" }],
    ["no default", { Type: "AWS::SSM::Parameter::Value<String>" }],
    ["a listed name with a version", { Type: "AWS::SSM::Parameter::Value<String>", Default: "/vocab/base/cluster-arn:1" }],
  ])("refuses a parameter of an unknown kind: %s", (_what, parameter) => {
    expect(withParameter(parameter)).toMatchObject({ rule: "parameter", detail: expect.stringContaining("Extra") as string });
  });
});

describe("references", () => {
  const resolve = "{{resolve:secretsmanager:prod}}";

  it.each([
    ["as text", resolve],
    ["within text", `prefix ${resolve}`],
    ["joined from parts", { "Fn::Join": ["", ["{{res", "olve:secretsmanager:", { Ref: "AWS::Region" }, "}}"]] }],
    ["joined by its delimiter", { "Fn::Join": ["resolve:", ["{{", "ssm:/vocab/base/prod/database-secret-arn}}"]] }],
    ["joined from a part that cannot be resolved", { "Fn::Join": ["", ["{{", { "Fn::Select": [0, ["resolve:ssm:x}}"]] }]] }],
    ["substituted", { "Fn::Sub": ["{{${Kind}:secretsmanager:prod}}", { Kind: "resolve" }] }],
  ])("Scenario: Dynamic reference is refused (%s)", (_what, value) => {
    const refusal = checkTemplate(withVariable(value), TEST);
    expect(refusal?.rule).toBe("reference");
    expect(refusal?.detail).toContain(HEALTH);
  });

  it("Scenario: Stack import is refused", () => {
    const refusal = checkTemplate(withVariable({ "Fn::ImportValue": "VocabApp-prod:SecretArn" }), TEST);
    expect(refusal?.rule).toBe("reference");
    expect(refusal?.detail).toContain(HEALTH);
    expect(refusal?.detail).toContain("Fn::ImportValue");
  });

  it.each(["Fn::Transform", "Fn::GetStackOutput", "Fn::ForEach::Each"])("refuses the function %s, which the check does not know", (name) => {
    expect(checkTemplate(withVariable({ [name]: ["x"] }), TEST)).toMatchObject({ rule: "reference", detail: expect.stringContaining(name) as string });
  });

  it("refuses a macro, and any other section it does not know", () => {
    for (const section of [{ Transform: "AWS::Include" }, { Hooks: {} }]) {
      expect(checkTemplate({ ...template(), ...section }, TEST)).toMatchObject({ rule: "reference", detail: expect.stringContaining(Object.keys(section)[0] ?? "") as string });
    }
  });

  it("refuses one outside the resources too, as in an output or a mapping", () => {
    const value = template();
    value.Outputs["Leak"] = { Value: resolve };
    expect(checkTemplate(value, TEST)).toMatchObject({ rule: "reference", detail: expect.stringContaining("Leak") as string });
    expect(checkTemplate({ ...template(), Mappings: { Map: { a: { b: resolve } } } }, TEST)?.rule).toBe("reference");
  });

  it("passes the functions and values it knows", () => {
    for (const value of ["{{name}}", { "Fn::Sub": "${!Literal} ${AWS::Region} ${WebBucketE51352C0.Arn}" }, { "Fn::If": ["C", { Ref: BUCKET }, { Ref: "AWS::NoValue" }] }]) {
      expect(checkTemplate(withVariable(value), TEST)).toBeUndefined();
    }
  });
});

describe("trust", () => {
  const LAMBDA = { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } };
  const role = (...Statement: unknown[]): Json => ({ Type: "AWS::IAM::Role", Properties: { AssumeRolePolicyDocument: { Version: "2012-10-17", Statement } } });
  const bucketPolicy = (statement: Json): Json => ({
    Type: "AWS::S3::BucketPolicy",
    Properties: { Bucket: { Ref: BUCKET }, PolicyDocument: { Statement: [{ Action: "s3:GetObject", Resource: { "Fn::Sub": `\${${BUCKET}.Arn}/*` }, ...statement }] } },
  });
  const refusedFor = (resource: Json, part: string): void => {
    const refusal = withResources({ Extra: resource });
    expect(refusal?.rule).toBe("trust");
    expect(refusal?.detail).toContain("Extra");
    expect(refusal?.detail).toContain(part);
  };

  it("Scenario: Trust outside the account is refused", () => {
    refusedFor(role({ ...LAMBDA, Principal: { AWS: "arn:aws:iam::999999999999:root" } }), "arn:aws:iam::999999999999:root");
    // Control: a role only a service may assume passes.
    expect(withResources({ Extra: role(LAMBDA) })).toBeUndefined();
  });

  it.each([
    ["the account itself", { AWS: { "Fn::Sub": "arn:aws:iam::${AWS::AccountId}:root" } }, account],
    ["everyone", "*", "*"],
    ["every service", { Service: "*" }, "*"],
    ["a service beside an account", { Service: ["lambda.amazonaws.com"], AWS: "999999999999" }, "999999999999"],
    ["a web identity", { Federated: "cognito-identity.amazonaws.com" }, "Federated"],
    ["a role of the same template", { AWS: { "Fn::GetAtt": [HEALTH_ROLE, "Arn"] } }, HEALTH_ROLE],
    ["a service named by an unresolved value", { Service: { "Fn::Select": [0, ["lambda.amazonaws.com"]] } }, "Fn::Select"],
    ["nobody", undefined, "no principal"],
  ])("refuses a role that trusts %s", (_what, principal, part) => {
    refusedFor(role({ ...LAMBDA, Principal: principal }), part);
  });

  it("refuses the one bad statement among good ones, and one inside a condition", () => {
    const bad = { ...LAMBDA, Principal: { AWS: "*" } };
    refusedFor(role(LAMBDA, bad), "*");
    refusedFor(role(LAMBDA, { "Fn::If": ["C", bad, { Ref: "AWS::NoValue" }] }), "*");
  });

  it("Scenario: Public bucket is refused", () => {
    for (const Principal of ["*", { AWS: "*" }]) refusedFor(bucketPolicy({ Effect: "Allow", Principal }), "*");
    // Controls: a service, and a role of the same template.
    for (const Principal of [{ Service: "cloudfront.amazonaws.com" }, { AWS: { "Fn::GetAtt": [HEALTH_ROLE, "Arn"] } }]) {
      expect(withResources({ Extra: bucketPolicy({ Effect: "Allow", Principal }) })).toBeUndefined();
    }
  });

  it("refuses a principal that is the template's own, but no role", () => {
    refusedFor(bucketPolicy({ Effect: "Allow", Principal: { AWS: { "Fn::GetAtt": [BUCKET, "Arn"] } } }), BUCKET);
  });

  it("Scenario: Denial for everyone passes", () => {
    const insecure = { Effect: "Deny", Action: "s3:*", Principal: { AWS: "*" }, Condition: { Bool: { "aws:SecureTransport": "false" } } };
    expect(withResources({ Extra: bucketPolicy(insecure) })).toBeUndefined();
    expect(withResources({ Extra: bucketPolicy({ ...insecure, NotPrincipal: { AWS: "x" }, Principal: undefined }) })).toBeUndefined();
  });

  it("refuses NotPrincipal in a statement that allows", () => {
    refusedFor(bucketPolicy({ Effect: "Allow", NotPrincipal: { AWS: "arn:aws:iam::999999999999:root" } }), "NotPrincipal");
  });

  it.each(["999999999999", "*", account, "arn:aws:iam::999999999999:root"])("refuses a Lambda permission for %s", (Principal) => {
    refusedFor({ Type: "AWS::Lambda::Permission", Properties: { Action: "lambda:InvokeFunction", FunctionName: { Ref: HEALTH }, Principal } }, Principal);
  });
});

describe("access", () => {
  /** A policy on the health function's role with one statement. */
  const policy = (statement: Json, attachment: Json = { Roles: [{ Ref: HEALTH_ROLE }] }): Json => ({
    Type: "AWS::IAM::Policy",
    Properties: { PolicyName: "extra", PolicyDocument: { Statement: [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", ...statement }] }, ...attachment },
  });
  const refusedFor = (resource: Json, part: string): void => {
    const refusal = withResources({ Extra: resource });
    expect(refusal?.rule).toBe("access");
    expect(refusal?.detail).toContain("Extra");
    expect(refusal?.detail).toContain(part);
  };
  const SECRET = "arn:aws:secretsmanager:eu-central-1:100159507559:secret:prod-AbCdEf";

  it("Scenario: Access to every secret is refused", () => {
    refusedFor(policy({ Resource: "*" }), "*");
  });

  it("Scenario: Access to a literal resource is refused", () => {
    refusedFor(policy({ Resource: SECRET }), SECRET);
    refusedFor(policy({ Resource: [{ Ref: CLUSTER }, SECRET] }), SECRET);
  });

  it.each([
    ["an own resource", { "Fn::GetAtt": [BUCKET, "Arn"] }],
    ["its content", { "Fn::Join": ["", [{ "Fn::GetAtt": [BUCKET, "Arn"] }, "/*"]] }],
    ["its versions", { "Fn::Sub": `\${${HEALTH}.Arn}:*` }],
    ["a listed parameter's value", { Ref: CLUSTER }],
    ["the CDK's asset bucket", { "Fn::Sub": "arn:${AWS::Partition}:s3:::cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}/*" }],
  ])("passes access to %s", (_what, Resource) => {
    expect(withResources({ Extra: policy({ Resource }) })).toBeUndefined();
  });

  it.each([
    ["an unresolved function", { "Fn::Select": [0, [{ Ref: CLUSTER }]] }, "Fn::Select"],
    ["a condition", { "Fn::If": ["C", { Ref: CLUSTER }, "*"] }, "Fn::If"],
    ["an unresolved part", { "Fn::Join": ["", [{ Ref: CLUSTER }, ":", { "Fn::Select": [0, ["x"]] }]] }, "Fn::Select"],
    ["a custom resource's answer", { "Fn::GetAtt": [MIGRATIONS, "Arn"] }, MIGRATIONS],
    ["an own name that starts another's", { "Fn::Join": ["", [{ "Fn::GetAtt": [BUCKET, "Arn"] }, "-other/*"]] }, "-other/*"],
    ["an ARN around an own name", { "Fn::Sub": `arn:aws:s3:::prod-\${${BUCKET}}` }, "prod-"],
    ["an asset bucket of another account", "arn:aws:s3:::cdk-hnb659fds-assets-999999999999-eu-central-1/*", "999999999999"],
    ["a bucket whose name starts as the asset bucket's", `arn:aws:s3:::cdk-hnb659fds-assets-${account}-${region}-x`, "-x"],
    ["nothing", undefined, "no resource"],
    ["an empty list", [], "no resource"],
  ])("refuses access to %s", (_what, Resource, part) => {
    refusedFor(policy({ Resource }), part);
  });

  it("allows * only for CloudFront invalidations", () => {
    const invalidate = ["cloudfront:GetInvalidation", "cloudfront:CreateInvalidation"];
    expect(withResources({ Extra: policy({ Action: invalidate, Resource: "*" }) })).toBeUndefined();
    refusedFor(policy({ Action: [...invalidate, "cloudfront:UpdateDistribution"], Resource: "*" }), "*");
    refusedFor(policy({ Action: "cloudfront:*", Resource: "*" }), "*");
    refusedFor(policy({ Action: [], Resource: "*" }), "*");
  });

  it("refuses NotAction and NotResource in a statement that allows, and passes them in one that denies", () => {
    const own = { Ref: CLUSTER };
    refusedFor(policy({ Action: undefined, NotAction: "iam:*", Resource: own }), "NotAction");
    refusedFor(policy({ NotResource: own }), "NotResource");
    expect(withResources({ Extra: policy({ Effect: "Deny", Action: undefined, NotAction: "iam:*", NotResource: own }) })).toBeUndefined();
  });

  it("takes an effect it cannot resolve as one that allows", () => {
    refusedFor(policy({ Effect: { "Fn::If": ["C", "Allow", "Deny"] }, Resource: "*" }), "*");
  });

  it("finds a statement wherever it is: in a role, in a policy of another kind, and as text", () => {
    const { Type, Properties } = template().Resources[HEALTH_ROLE] ?? { Type: "", Properties: {} };
    const statement = { Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: "*" };
    refusedFor({ Type, Properties: { ...Properties, Policies: [{ PolicyName: "inline", PolicyDocument: { Statement: statement } }] } }, "*");
    refusedFor({ Type: "AWS::S3::Bucket", Properties: { Nested: [{ Deeper: statement }] } }, "*");
    refusedFor({ Type: "AWS::S3::Bucket", Properties: { Policy: JSON.stringify({ Statement: [statement] }) } }, "text");
    refusedFor({ Type: "AWS::S3::Bucket", Properties: { Policy: { "Fn::Join": ["", ['{"Eff', 'ect" : "Allow"}']] } } }, "text");
  });

  const role = (changes: Json): Json => ({
    Type: "AWS::IAM::Role",
    Properties: { AssumeRolePolicyDocument: { Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } }] }, ...changes },
  });

  it("Scenario: Administrator policy is refused", () => {
    refusedFor(role({ ManagedPolicyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"] }), "AdministratorAccess");
    refusedFor(role({ ManagedPolicyArns: [{ "Fn::Sub": "arn:${AWS::Partition}:iam::aws:policy/AdministratorAccess" }] }), "AdministratorAccess");
    refusedFor(role({ ManagedPolicyArns: { "Fn::Split": [",", "a,b"] } }), "Fn::Split");
    // Control: the Lambda basic execution role's.
    expect(withResources({ Extra: role({ ManagedPolicyArns: ["arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"] }) })).toBeUndefined();
    // A managed policy of the template's own is no AWS one: its statements are checked where it is.
    const own = template();
    own.Resources["Extra"] = role({ ManagedPolicyArns: [{ Ref: "Own" }] }) as Template["Resources"][string];
    own.Resources["Own"] = { Type: "AWS::IAM::ManagedPolicy", Properties: {} };
    expect(checkTemplate(own, { ...TEST, resourceTypes: [...resourceTypes, "AWS::IAM::ManagedPolicy"] })).toBeUndefined();
  });

  it("Scenario: Policy on another stack's role is refused", () => {
    const own = { Resource: { Ref: CLUSTER } };
    refusedFor(policy(own, { Roles: ["VocabApp-prod-ApiHealthFunctionServiceRole"] }), "VocabApp-prod-ApiHealthFunctionServiceRole");
    refusedFor(policy(own, { Roles: [{ Ref: HEALTH_ROLE }, "VocabApp-prod-Role"] }), "VocabApp-prod-Role");
    refusedFor(policy(own, { Roles: [{ Ref: BUCKET }] }), BUCKET);
    refusedFor(policy(own, { Roles: { "Fn::Split": [",", "a,b"] } }), "Fn::Split");
    refusedFor(policy(own, { Users: ["someone"] }), "Users");
    refusedFor(policy(own, { Groups: ["admins"] }), "Groups");
  });
});
