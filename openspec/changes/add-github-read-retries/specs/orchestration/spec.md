# Spec Delta

## ADDED Requirements

### Requirement: GitHub reads are retried after network errors
Each request with which the Forge reads from GitHub's REST API SHALL be tried up to 3 times, with a backoff, when it fails with a network error or GitHub answers with a 5xx status. It SHALL not be tried again after any other answer.

#### Scenario: Read is retried after a dropped connection
- **WHEN** GitHub closes the connection on the first request for an issue and answers the second
- **THEN** the Forge returns the issue, after two requests and one backoff wait

#### Scenario: Read is retried after a server error
- **WHEN** GitHub answers the first two requests for an issue with 502 and the third with the issue
- **THEN** the Forge returns the issue, after three requests and two backoff waits

#### Scenario: Read is not retried after a refusal
- **WHEN** GitHub answers a request for an issue with 401, 403, 404 or 429
- **THEN** the read fails after one request, with that status

#### Scenario: Only the failed page is read again
- **WHEN** an issue's comments fill two pages, and the connection drops on the first request for the second page
- **THEN** the Forge returns the comments of both pages, each once, after one request for the first page and two for the second

### Requirement: A cut-off answer is never used
When the connection drops before the whole answer to a read has arrived, the Forge SHALL treat it as a network error of that request, and SHALL not return an empty or partial result.

#### Scenario: Cut-off answer is read again
- **WHEN** the connection drops in the middle of the first answer to a request for an issue's comments, and the second answer arrives whole
- **THEN** the Forge returns all the comments of the second answer, after one backoff wait

#### Scenario: Answers that stay cut off fail the read
- **WHEN** the connection drops in the middle of all 3 answers to a request for a branch's open pull request
- **THEN** the read fails, and does not report that there is no pull request

### Requirement: A failed read names its network error
A read whose 3 tries all fail with a network error SHALL fail with an error that names what was read, the number of tries and the network error's message, with its code when it has one. Nothing else from the underlying error SHALL be in it. A read that ends on a 5xx answer SHALL fail with that answer's status.

#### Scenario: Read that keeps failing names its error
- **WHEN** GitHub closes the connection on all 3 requests for issue #72
- **THEN** the error names the reading of issue #72, the 3 tries and the code `UND_ERR_SOCKET`, and does not contain the token

#### Scenario: Read that ends on a server error keeps its status
- **WHEN** GitHub answers all 3 requests for an issue with 503
- **THEN** the read fails with status 503

### Requirement: GitHub writes are sent once
A request with which the Forge changes something on GitHub SHALL be sent once, whatever its outcome, since GitHub may have carried it out before the connection dropped.

#### Scenario: Dropped comment is not sent again
- **WHEN** GitHub closes the connection on the request that posts a comment
- **THEN** the call fails after one request, with no backoff wait

#### Scenario: Merge is not sent again after a server error
- **WHEN** GitHub answers the request that merges a pull request with 502
- **THEN** the call fails after one request, with status 502
