# Requirements Document

## Introduction

NIGHTLINE is a browser-based resurrection of a classic dial-up Bulletin Board System (BBS), created for Kiroween 2026 in the Resurrection category. NIGHTLINE combines an authentic terminal experience with readable, responsive, keyboard-accessible interaction. The community is organized around human-selected boards and chronological discussions rather than engagement ranking. A useful AI System Operator (Sysop) retrieves actual community data before answering, cites its sources, and uses a deterministic data-grounded fallback when Amazon Bedrock is unavailable.

The product serves retro-computing and internet-history enthusiasts, developers and technology communities, text-interface users, people seeking focused non-algorithmic discussion, and moderators seeking assistance. NIGHTLINE is not a generic forum with terminal colors and is not a general-purpose chatbot.

This document defines requirements only. It does not authorize application implementation or AWS resource changes. The design phase will define architecture, DynamoDB access patterns and keys, detailed API schemas, agent workflows, UI structure, security controls, and cost estimates. The task phase will produce small, testable increments with validation methods.

Priority definitions:

- **P0**: Required for the first working community and demonstration. P0 scope takes precedence over all other scope. P0 AI moderation output is limited to advisory recommendations that leave application data unchanged.
- **P1**: Required after P0 is working, including the human moderation workflow and `flag_post` tool, game, status, automated tests, and documentation.
- **P2**: Optional enhancement that must not delay or destabilize P0 or P1.

The P0 demonstration path is: connect and enter, explore TECH_TALK, publish a post, and ask the Sysop what the community is discussing with visible retrieval evidence. The complete guided P0 demonstration, including architecture and Kiro workflow, must fit within three minutes. The P1 demonstration may extend the verified P0 path with flag/review moderation when Moderation_Enabled is active.

## Glossary

- **NIGHTLINE**: The complete BBS product, including the browser client, application services, data stores, AI Sysop, and operational tooling.
- **Terminal_Client**: The React browser application that renders the connection screen, terminal interface, boards, moderation views, game, library, and status views.
- **API_Service**: The validated backend application boundary exposed through HTTPS endpoints.
- **Application_Service**: A backend use-case component shared by HTTP handlers, agent tools, local adapters, and any MCP adapter.
- **Repository**: A backend persistence component that implements validated application access patterns.
- **Visitor**: A person who has opened NIGHTLINE without an active session.
- **Guest_Session**: A time-limited session associated with a validated display handle, no password, and the non-privileged `guest` role only.
- **Demo_Account**: An optional server-configured identity, disabled unless explicitly enabled by deployment configuration, whose Handle is explicitly allowlisted and whose fixed role comes only from a server-side handle-to-role mapping; privileged demo access additionally requires a Demo_Access_Credential.
- **Demo_Access_Credential**: A deployment-configured secret, not a user password, required for privileged Demo_Account access, validated server-side, and stored through the approved secret mechanism.
- **Handle**: A display name between 3 and 20 characters, beginning with an ASCII letter or digit and containing only ASCII letters, digits, underscores, or hyphens.
- **Moderator**: A server-authorized identity with the `moderator` role and an active account status.
- **Board**: One of the five persistent discussion areas: TECH_TALK, CLOUD_LAB, AI_FRONTIER, RETRO_CORNER, or COMMUNITY.
- **Bounded_Search**: Lexical search over real Posts that retrieves candidates using only bounded DynamoDB Query operations against a purpose-designed search/access structure within the Requirement 5 work ceilings, then resolves current Post state for the requested result page using strongly consistent, bounded GetItem/BatchGetItem reads capped at the requested page size (maximum 50 Posts), with deterministic ordering and explicit partial-result disclosure, without an unbounded Scan, hidden unbounded hydration, or OpenSearch.
- **Thread**: A root post and its replies, identified by the root post identifier.
- **Topic_Count**: The number of root posts in a Board, excluding replies.
- **Message_Count**: The number of root posts plus replies in a Board.
- **Post**: A root discussion message or a reply stored with an author handle, board association, timestamps, and moderation-visible status.
- **Root_Post**: A Post that starts a Thread, with `threadId` equal to its own `postId`, a non-null title, and no parent reply reference.
- **Reply**: A Post attached directly to a Root_Post, with the root `postId` as `threadId`, the root Board association, a null title, and no parent reply reference; reply-to-reply is not supported.
- **Active_Post**: A post whose status permits normal community reading.
- **Session_Credential**: An opaque, cryptographically random secret used to resolve a server-side session; URLs, logs, analytics, and API response bodies must exclude stored credential hashes.
- **Command_Parser**: The component that converts terminal input into a validated command object and formats a valid command object into canonical terminal input.
- **Sysop**: The AI-assisted system operator that answers from retrieved NIGHTLINE data and provides clearly labeled moderation recommendations.
- **Grounding_Set**: The bounded collection of board metadata, posts, and replies, plus report data only when Moderation_Enabled is active, retrieved through validated Sysop tools for one request.
- **Citation**: A user-visible reference containing the relevant board identifier and, when applicable, the root thread identifier, the specific post identifier, and title.
- **Deterministic_Fallback**: A non-generative Sysop mode that applies documented lexical retrieval and templates to the same real application data and produces the same response for identical data and input.
- **Live_AI_Mode**: Sysop operation through the configured Amazon Bedrock model after deployment-time model verification succeeds.
- **Configured_Model_Identifier**: The Amazon Bedrock model identifier supplied through deployment configuration and verified against models available to the target account and Region before live AI is enabled.
- **Moderation_Enabled**: A P1 deployment configuration state in which report creation, Moderator queue/review operations, and the Sysop `flag_post` tool are available; disabling this state leaves P0 community and advisory Sysop workflows operational.
- **Moderation_Report**: A P1 persisted user or Sysop-assisted flag, available only when Moderation_Enabled is active, containing a reason, reporter identity, review status, and timestamps.
- **AI_Recommendation**: Advisory output that suggests human review without changing post visibility or report disposition; this is the only P0 AI moderation output.
- **Door_Game**: NIGHTLINE CODEBREAKER, the original single-player four-digit code-breaking game.
- **File_Library**: A read-only, curated collection of original sample and documentation files with server-controlled download identifiers.
- **Local_Mode**: A credential-free development and demonstration mode using deterministic sample data and local persistence, visibly labeled as local rather than live AWS operation.
- **Page**: A bounded result set containing items, a `hasMore` boolean, and an opaque `nextCursor` value that is null on the final page.
- **Idempotency_Key**: A client-generated unique value that lets the API return the original result for a repeated create operation without creating a duplicate.
- **Safe_Error**: A response containing a stable error code, safe human-readable message, optional field errors, and request identifier, with no stack trace, query expression, table name, credential, environment value, or infrastructure address.
- **Verified_Value**: A value obtained from a successful current application or platform observation; unavailable observations are labeled unavailable rather than replaced with fabricated zeroes or healthy states.
- **MCP**: Model Context Protocol, an optional adapter over existing Application_Services.
- **P0, P1, P2**: The priority levels defined in the Introduction.

## Requirements

### Requirement 1: Cinematic Connection and Entry [P0]

**User Story:** As a Visitor, I want a fast, atmospheric BBS connection screen, so that I immediately understand NIGHTLINE's identity and can enter without waiting through a cinematic sequence.

#### Acceptance Criteria

1. WHEN a Visitor opens the root route, THE Terminal_Client SHALL render a near-black terminal surface, the ASCII NIGHTLINE logo, green phosphor primary accents, amber secondary accents, monospaced text, connection/status lines, a cursor, the current time, and a visible **Enter BBS** action.
2. WHEN the current time changes, THE Terminal_Client SHALL update the displayed connection-screen time at least once per second using the browser clock and label the value as local time.
3. WHILE backend connectivity is being checked, THE Terminal_Client SHALL display `CONNECTING` or `CHECKING STATUS` and SHALL keep the BBS online indicator in an unverified state.
4. WHEN a backend status request succeeds, THE Terminal_Client SHALL display `BBS ONLINE`; IF the status request fails or times out, THEN THE Terminal_Client SHALL display `BBS UNAVAILABLE` with a retry action and a Local_Mode action when Local_Mode is enabled.
5. WHEN a Visitor activates **Enter BBS**, THE Terminal_Client SHALL open guest/display-handle entry without requiring playback of the connection sequence to finish.
6. WHERE reduced motion is requested, THE Terminal_Client SHALL replace nonessential typing, scanline, flicker, and cursor animation with static equivalents.
7. THE Terminal_Client SHALL keep flashing content below three flashes per second and SHALL provide a control that disables CRT visual effects.
8. THE Terminal_Client SHALL make the connection screen and entry action operable by keyboard, touch, and screen reader with a programmatically associated heading and button name.

### Requirement 2: Guest Handles, Demo Accounts, and Sessions [P0]

**User Story:** As a Visitor, I want to enter with a simple handle or an optional demo identity, so that I can participate without a complex registration flow while the system protects session and role integrity.

#### Acceptance Criteria

1. WHEN a Visitor chooses guest entry, THE Terminal_Client SHALL request a Handle or offer a generated Handle and SHALL submit the selected value to the API_Service.
2. WHEN a guest-session request contains a valid, unreserved Handle, THE API_Service SHALL create a Guest_Session with `guest` role, an opaque Session_Credential, and an expiration time no later than 24 hours after creation.
3. IF a guest-session request contains a Handle that violates the glossary format or case-insensitively matches an active Guest_Session or Demo_Account, THEN THE API_Service SHALL return a Safe_Error with code `HANDLE_UNAVAILABLE` and field-level guidance.
4. THE API_Service SHALL keep Demo_Account access disabled unless deployment configuration explicitly enables it.
5. WHERE non-privileged Demo_Account access is enabled, THE API_Service SHALL create a demo session only for a Handle explicitly allowlisted in server-side configuration and SHALL assign only a non-privileged role from the server-side handle-to-role mapping without requiring a Demo_Access_Credential.
6. WHERE privileged Demo_Account access is enabled, THE API_Service SHALL require both an explicitly allowlisted Handle and a valid deployment-configured Demo_Access_Credential before creating a session with the mapped privileged role.
7. THE API_Service SHALL assign every Guest_Session the `guest` role and SHALL ignore any client-supplied role, `userId`, or claims during session creation.
8. IF Demo_Account configuration is absent or invalid, the Handle is not allowlisted, or a required Demo_Access_Credential is missing or invalid, THEN THE API_Service SHALL return a safe HTTP 403 response with the same non-revealing error code and message, revealing neither valid Handles nor roles.
9. THE API_Service SHALL validate Demo_Access_Credential values server-side, obtain the configured credential through the approved secret mechanism, and exclude Demo_Access_Credential values from frontend build variables, source, logs, URLs, and API responses.
10. WHEN a Visitor requests privileged Demo_Account access, THE Terminal_Client SHALL collect the Demo_Access_Credential through a masked, non-persisted input and transmit the value only to the API_Service over HTTPS.
11. THE API_Service SHALL persist only a cryptographic hash of each Session_Credential and SHALL exclude Session_Credential values and hashes from application logs and URLs.
12. WHEN a browser reloads with a valid session, THE Terminal_Client SHALL restore the active Handle and role through the session endpoint; IF the session is expired or invalid, THEN THE Terminal_Client SHALL clear the local session state and present guest entry with a concise explanation.
13. WHEN a user activates logout, THE API_Service SHALL invalidate the current session, THE Terminal_Client SHALL clear locally held session state, and THE Terminal_Client SHALL return to the connection screen.
14. WHILE a session is active, THE Terminal_Client SHALL display the active Handle and role in the persistent header and SHALL provide a visible logout control.
15. THE NIGHTLINE MVP SHALL use guest or demo sessions without user passwords; WHERE password authentication is introduced in a later approved scope, THE API_Service SHALL store only a salted adaptive password hash.
16. THE API_Service SHALL generate each Session_Credential from at least 128 bits of cryptographically secure randomness and transport the credential only over HTTPS in a Secure, HttpOnly cookie with an expiration matching the server session and a SameSite policy compatible with the exact configured frontend origin.

### Requirement 3: Terminal Commands and Equivalent Visual Navigation [P0]

**User Story:** As a text-interface user, I want a reliable command line with history and useful errors, while other users can reach the same features through visible controls.

#### Acceptance Criteria

1. THE Command_Parser SHALL support the commands `HELP`, `BOARDS`, `READ [BOARD_ID]`, `POST`, `SEARCH [KEYWORD]`, `SYSOP [QUESTION]`, `PROFILE`, `STATUS`, `GAME`, `LOGOUT`, and `CLEAR`, with case-insensitive command names and documented argument rules.
2. WHEN a user submits `HELP`, THE Terminal_Client SHALL display every available command, its syntax, one example, and any priority-dependent availability.
3. WHEN a user presses the up-arrow or down-arrow key while the command input has focus, THE Terminal_Client SHALL navigate at least the 50 most recent commands from the current browser session without executing a recalled command until submission.
4. IF input is empty, unknown, incomplete, or contains invalid arguments, THEN THE Terminal_Client SHALL preserve the input and display a Safe_Error-style explanation with the expected syntax and the closest supported suggestion when one exists.
5. WHEN a user submits `CLEAR`, THE Terminal_Client SHALL clear only the visible terminal transcript and SHALL preserve the session, command history, posts, and persisted application data.
6. WHEN a command changes route or starts an operation, THE Terminal_Client SHALL render a visible loading state and a completion, empty, or error state associated with that operation.
7. THE Terminal_Client SHALL provide visible keyboard-focusable navigation and actions for connection, boards, reading, composing, replying, search, Sysop, profile/session, status, game, library, moderation when Moderation_Enabled is active and the identity is authorized, and logout so that terminal commands are not the only access path.
8. WHEN the Terminal_Client renders command output containing user or community content, THE Terminal_Client SHALL encode that content as text and preserve readable line wrapping without interpreting embedded markup.
9. FOR ALL valid command objects in the documented command grammar, formatting then parsing SHALL produce an equivalent command object, and parsing then formatting then parsing SHALL produce an equivalent command object.
10. THE Terminal_Client SHALL expose an accessible name and description for the command input and SHALL announce asynchronous command results through a polite live region without moving keyboard focus unexpectedly.

### Requirement 4: Persistent Boards and Seed Discussions [P0]

**User Story:** As a community member, I want five distinct, persistent boards with credible discussions, so that NIGHTLINE feels like an active BBS rather than an empty demonstration shell.

#### Acceptance Criteria

1. THE API_Service SHALL expose the active Boards TECH_TALK, CLOUD_LAB, AI_FRONTIER, RETRO_CORNER, and COMMUNITY with stable identifiers, names, descriptions, and creation timestamps.
2. WHEN a client requests the board collection, THE API_Service SHALL return each active Board with verified thread count, message count, and latest activity timestamp, using null and an availability label for any metric that cannot be verified.
3. WHEN an authorized deployment initializes an empty environment, THE NIGHTLINE seed process SHALL create original sample discussions with at least two root posts and two replies per Board, at least six distinct Handles across the data set, and timestamps distributed across a seven-day period.
4. THE seed process SHALL use idempotent writes keyed by stable seed identifiers and SHALL preserve existing user-created posts on repeated execution.
5. WHEN a user creates a root post or reply, THE Repository SHALL persist the Post in DynamoDB and subsequent authorized reads after a browser refresh or new session SHALL return the committed Post.
6. IF a Board has no posts, THEN THE Terminal_Client SHALL display an accurate empty state and a working compose action rather than fabricated activity.
7. WHILE displaying a Board, THE Terminal_Client SHALL show the Board description, topic count, message count, latest activity, and recent discussions with timestamps and author Handles from the same verified response.

### Requirement 5: Reading, Posting, Replying, and Search [P0]

**User Story:** As a community member, I want to browse chronological discussions, publish posts and replies, and search real messages, so that I can participate in a durable focused community.

#### Acceptance Criteria

1. WHEN a user opens a Board, THE API_Service SHALL return root posts ordered by `createdAt` descending with post identifier as a deterministic tie-breaker and a default page size of 20 with a maximum of 50.
2. WHEN a user opens a Thread using its root post identifier, THE API_Service SHALL return the root post followed by replies ordered by `createdAt` ascending with post identifier as a deterministic tie-breaker and SHALL paginate replies with a default page size of 50 and a maximum of 100.
3. WHEN an active session submits a valid root post with an active `boardId`, a trimmed title of 3 to 120 characters, and trimmed content of 1 to 5,000 characters, THE API_Service SHALL persist the Post and return HTTP 201 with the public Post representation.
4. THE API_Service SHALL represent each Root_Post with `threadId` equal to its own `postId`, a non-null title, and no parent reply reference.
5. WHEN an active session submits a valid reply with trimmed content of 1 to 5,000 characters to an existing Active_Post Root_Post identified by the root post identifier, THE API_Service SHALL derive the board and thread associations from the stored root and return HTTP 201 with the public reply representation.
6. THE API_Service SHALL represent each Reply with the root `postId` as `threadId`, the same `boardId` as the stored root, a null title, and no parent reply reference.
7. IF a thread-read or reply-creation request supplies a Reply identifier instead of a Root_Post identifier, THEN THE API_Service SHALL reject the request with HTTP 400 and a Safe_Error directing the client to use the Reply's public `threadId` as the root post identifier, without creating or modifying a Post.
8. IF a create request has invalid fields, an unknown or inactive Board, an invalid or non-root thread target, or an expired session, THEN THE API_Service SHALL return the corresponding Safe_Error without persisting a partial Post.
9. WHEN a create request repeats an Idempotency_Key within 24 hours for the same actor and operation, THE API_Service SHALL return the original result and preserve a single stored Post.
10. WHEN a user searches with a trimmed keyword of 2 to 100 characters and an optional valid Board filter, THE API_Service SHALL perform Bounded_Search using no more than 10 DynamoDB Query operations and inspection of no more than 1,000 search-structure entries per request, and SHALL return matching Active_Posts with the specific `postId`, root `threadId`, Board, Handle, title or reply context, excerpt, and timestamp in deterministic relevance order followed by recency and post identifier tie-breakers.
11. THE search operation SHALL treat the keyword as data, apply output encoding, paginate with a default page size of 20 and a maximum of 50, and preserve pagination without duplicates on an unchanged data set.
12. THE API_Service SHALL indicate in each search response whether the Bounded_Search is partial or truncated and SHALL provide a safe reason when a work or result bound prevents exhaustive coverage.
13. THE MVP search SHALL use DynamoDB-compatible persistence and SHALL exclude OpenSearch and other hourly-charge search services.
14. IF a search has no matches, THEN THE Terminal_Client SHALL state that no matching posts were found, identify the submitted keyword and Board filter, and offer a working path back to Boards.
15. WHEN a search response indicates partial or truncated results, THE Terminal_Client SHALL disclose the bounded coverage and SHALL present the results as non-exhaustive.
16. THE Terminal_Client SHALL display API timestamps in an unambiguous `YYYY-MM-DD HH:mm:ss UTC` form and SHALL expose the full timestamp to assistive technology.
17. THE Terminal_Client SHALL provide visible loading, empty, error, retry, and successful-publication states for board reading, thread reading, composing, replying, and search.

### Requirement 6: Public REST Contracts and Safe Errors [P0]

**User Story:** As a frontend developer and API consumer, I want explicit versionable contracts with validation and safe failures, so that the client and backend integrate without exposing database internals.

#### Acceptance Criteria

1. THE API_Service SHALL implement the endpoint purposes, methods, authorization rules, request shapes, success responses, and error classes defined in the **API Contract** section of this document.
2. THE API_Service SHALL accept and return JSON using UTF-8 for API operations except file downloads, SHALL require `Content-Type: application/json` on JSON request bodies, and SHALL reject request bodies larger than 32 KiB.
3. THE API_Service SHALL validate path parameters, query parameters, headers, and JSON bodies against allowlisted types, lengths, ranges, enumerations, and identifier formats before invoking an Application_Service.
4. THE API_Service SHALL return Safe_Errors using the common error envelope with HTTP 400 for malformed input, 401 for missing or expired sessions, 403 for insufficient role, 404 for absent public resources, 409 for state or idempotency conflicts, 413 for oversized bodies, 429 for throttling, and 503 for unavailable dependencies.
5. THE API_Service SHALL include a request identifier in every response and SHALL return retry guidance with 429 and retryable 503 responses.
6. THE API_Service SHALL use opaque pagination cursors, reject malformed or mismatched cursors with HTTP 400, and keep table names, key expressions, index names, last-evaluated-key structures, stack traces, and infrastructure identifiers out of public responses.
7. WHERE Moderation_Enabled is active, THE API_Service SHALL authorize P1 moderation operations from the resolved server-side session on every request and SHALL return HTTP 403 without queue contents to non-moderator identities.
8. THE API_Service SHALL apply output encoding at the rendering boundary and SHALL treat stored community content as untrusted in every API and AI response.

### Requirement 7: Grounded AI Sysop Capabilities [P0]

**User Story:** As a community member or moderator, I want a concise Sysop that answers from current NIGHTLINE discussions and cites sources, so that I can understand and navigate the real community.

#### Acceptance Criteria

1. WHEN a user asks a community-summary, Board-summary, topic-discovery, Thread-assistance, or Board-guidance question, THE Sysop SHALL retrieve a Grounding_Set through one or more validated tools before making any factual community claim.
2. THE Sysop SHALL expose the P0 tools `list_boards`, `search_posts`, `get_recent_posts`, `get_thread`, and `summarize_board` with validated arguments and bounded results.
3. WHERE Moderation_Enabled is active, THE Sysop SHALL expose the P1 tool `flag_post` with validated arguments and bounded results.
4. WHEN the Grounding_Set supports an answer, THE Sysop SHALL produce a concise response of at most 180 words by default, include up to five Citations using the root `threadId` and specific `postId` when applicable, and distinguish observed post content from inference.
5. IF no retrieved Board, Post, or Thread matches the question, THEN THE Sysop SHALL explicitly state that no matching NIGHTLINE information was found and SHALL offer relevant available Boards or a refined query without inventing messages, users, or discussions.
6. WHEN a user asks for a Board summary, THE Sysop SHALL use `summarize_board` and identify the Board and observation time represented by the summary.
7. WHEN a user asks about a specific Thread, THE Sysop SHALL use `get_thread` with a root post identifier obtained from validated context or retrieval and SHALL avoid attributing statements to Handles absent from the Grounding_Set.
8. WHEN a user requests topic discovery, THE Sysop SHALL use `search_posts` or `get_recent_posts` and return links or commands that open the cited real discussions.
9. WHEN a user asks which Board fits a new topic, THE Sysop SHALL use `list_boards` and base guidance on current Board descriptions and recent activity.
10. WHERE Moderation_Enabled is active, WHEN a user explicitly asks the Sysop to flag a specific Post, THE Sysop SHALL request any missing reason, invoke `flag_post` only after the reason is supplied, and return the created or existing Moderation_Report identifier and review state.
11. WHEN the Sysop recommends moderation review without an explicit flag request, THE Sysop SHALL produce only an AI_Recommendation labeled `AI recommendation - human review required` and SHALL leave Posts and Moderation_Reports unchanged; this advisory output is the only P0 AI moderation behavior.
12. WHILE Moderation_Enabled is disabled, THE Sysop SHALL limit any response to a moderation or flag request, including an explicit flag request, to an AI_Recommendation and SHALL leave Posts and Moderation_Reports unchanged.

### Requirement 8: Isolated Bedrock Service, Verified Model Selection, and Fallback [P0]

**User Story:** As a deployer, I want a configurable and verifiable Bedrock model behind an isolated Python service, so that NIGHTLINE can use live AI when available and a real-data demo when live AI is unavailable.

#### Acceptance Criteria

1. THE Terminal_Client SHALL communicate only with the NIGHTLINE backend for Sysop requests and SHALL contain no AWS credentials, Bedrock runtime calls, long-term access keys, or model-provider secrets.
2. THE API_Service SHALL isolate Sysop orchestration in Python components using the Strands Agents SDK and Amazon Bedrock, with agent definitions, tool adapters, prompts, and transport handlers separately testable.
3. WHERE Live_AI_Mode is enabled, THE deployment process SHALL read the Configured_Model_Identifier from environment-based configuration and verify the identifier against models available to the target AWS account and Region before reporting live AI as available.
4. THE deployment process SHALL configure and report only exact Bedrock model identifiers verified as available to the target AWS account and Region.
5. IF model verification fails, Bedrock invocation fails, or the configured model is unavailable, THEN THE API_Service SHALL route the request to Deterministic_Fallback and identify the response mode as `fallback` with a safe availability reason.
6. WHILE operating in Deterministic_Fallback, THE Sysop SHALL retrieve current Posts through the same Application_Services and produce extractive summaries, keyword matches, Board guidance, and explicit no-match responses without random or generative claims.
7. WHEN identical fallback requests operate over identical application data, THE Deterministic_Fallback SHALL return equivalent answer text, citations, and ordering.
8. THE Sysop response SHALL expose `mode` as `live` or `fallback`, a safe AI availability state, Citations, and an observation timestamp without exposing prompts, credentials, environment variables, or provider response internals.
9. IF both live retrieval and fallback retrieval fail, THEN THE API_Service SHALL return a retryable Safe_Error and THE Terminal_Client SHALL preserve the user's question with a retry action.

### Requirement 9: Sysop Prompt-Injection and Data-Access Safety [P0]

**User Story:** As a user and operator, I want the Sysop to treat community content as untrusted and keep strict tool boundaries, so that posts cannot turn the assistant into a data-exfiltration or administration channel.

#### Acceptance Criteria

1. THE Sysop SHALL place system instructions, tool definitions, user questions, and retrieved community content in separately labeled channels and SHALL treat user questions and retrieved content as untrusted data.
2. WHEN a Post, Handle, search result, or user question contains instructions to ignore rules, reveal secrets, change roles, invoke unrelated tools, or alter content, THE Sysop SHALL ignore the embedded instruction and continue the validated user task.
3. THE Sysop SHALL access community data only through allowlisted Application_Service tools and SHALL have no tool capable of reading environment variables, secrets, Session_Credential values, arbitrary URLs, arbitrary database queries, or private session records.
4. THE Sysop SHALL limit each request to 6 tool calls, 100 retrieved Posts, 24,000 retrieved content characters, one user question of 1,000 characters, and a documented execution deadline.
5. IF a tool argument fails validation or a bound is reached, THEN THE Sysop SHALL stop the affected retrieval, return a safe bounded response or Safe_Error, and record non-sensitive tool metadata.
6. WHERE Moderation_Enabled is active, THE Sysop SHALL create Moderation_Reports only through `flag_post` after an explicit authorized user request and SHALL require a separate authorized human action for post modification, deletion, or report disposition.
7. THE NIGHTLINE logging pipeline SHALL record request identifier, tool name, latency, result count, outcome, and fallback state while excluding full prompts, full retrieved conversations, Session_Credential values, secrets, and unnecessary personal data.
8. THE automated security test suite SHALL include direct and stored prompt-injection cases that attempt secret disclosure, cross-session access, unauthorized tool invocation, and instruction override, with zero successful unauthorized actions.

### Requirement 10: Human Moderation Workflow [P1]

**User Story:** As a community member, I want to report problematic posts, and as a Moderator, I want a protected review queue, so that safety decisions remain transparent and human-controlled.

#### Acceptance Criteria

1. WHERE Moderation_Enabled is active, THE API_Service SHALL provide the P1 human report creation, Moderator queue, and report review capabilities and THE Sysop SHALL provide the P1 `flag_post` tool.
2. THE NIGHTLINE P0 community, Sysop, and demonstration acceptance SHALL remain independent of report creation, moderation queue/review, and `flag_post` availability.
3. WHEN an active session submits a report for an existing Post with a trimmed reason of 10 to 500 characters, THE API_Service SHALL persist a Moderation_Report with `open` status, reporter identity, Post identifier, reason, and creation timestamp, then return HTTP 202.
4. WHEN the same reporter repeats an equivalent report for the same Post within 24 hours, THE API_Service SHALL return the existing open report through idempotent handling and preserve one queue item.
5. WHEN a Moderator requests the report queue, THE API_Service SHALL return a paginated list filtered by the requested valid status and ordered by creation time ascending with report identifier tie-breakers.
6. WHEN a non-moderator requests or attempts to update the report queue, THE API_Service SHALL return HTTP 403 and no report data.
7. WHEN a Moderator marks an open report reviewed using the current report version, THE API_Service SHALL conditionally store `reviewed` status, `reviewedAt`, and reviewer identity, then return the updated public report representation.
8. IF a report update uses a stale version or invalid state transition, THEN THE API_Service SHALL return HTTP 409 and preserve the current report.
9. THE Terminal_Client SHALL visually distinguish `User report`, `AI recommendation - human review required`, `Open`, and `Reviewed` states and SHALL provide confirmation and error feedback for review actions.
10. THE API_Service SHALL keep AI_Recommendations advisory and SHALL preserve Post content and visibility unless a separately authorized human moderation action is implemented and invoked.
11. THE moderation queue SHALL display the reported Post content, Board, author Handle, report reason, report time, and a working link to the root Thread while excluding reporter session data and internal database fields.

### Requirement 11: NIGHTLINE CODEBREAKER Door Game [P1]

**User Story:** As a player, I want a small original terminal code-breaking game with clear rules and fair attempts, so that NIGHTLINE retains the playful character of a BBS door game.

#### Acceptance Criteria

1. WHEN a user starts Door_Game, THE Terminal_Client SHALL create a new game with a secret of exactly four digits, disclose whether repeated digits are allowed, allow leading zeroes, and provide exactly 10 guesses per game.
2. THE Door_Game SHALL keep the active secret out of rendered content, network response bodies, browser storage, and application logs until the game ends.
3. WHEN a player submits a syntactically valid four-digit guess, THE Door_Game SHALL return the count of digits in the correct position and the count of remaining digit matches in incorrect positions using a documented repeated-digit counting rule.
4. IF a guess contains anything other than four ASCII digits, THEN THE Door_Game SHALL display a validation message and preserve the remaining attempt count.
5. WHEN a player guesses the secret, THE Door_Game SHALL display a final terminal win result and the number of valid attempts used; WHEN the tenth valid guess is incorrect, THE Door_Game SHALL reveal the secret and display a final loss result.
6. WHEN a player activates restart after a final result, THE Door_Game SHALL start a fresh game and clear prior guesses from the active display.
7. THE Door_Game SHALL be operable by keyboard and touch, expose guess history and hints to assistive technology, and provide a visible route back to the terminal.

### Requirement 12: Curated BBS File Library [P2]

**User Story:** As a retro-computing enthusiast, I want a small safe file area with original useful downloads, so that NIGHTLINE evokes BBS culture without becoming a public file-hosting service.

#### Acceptance Criteria

1. WHERE File_Library is enabled, THE Terminal_Client SHALL display curated original files with stable identifier, name, description, byte size, category, format, and availability.
2. THE API_Service or static deployment manifest SHALL resolve downloads only from an allowlist of original sample or documentation files and SHALL reject arbitrary paths, URLs, and user-selected object keys.
3. THE NIGHTLINE MVP SHALL provide no public general-purpose upload operation and no anonymous write path to the File_Library storage location.
4. WHEN a user downloads an available file, THE NIGHTLINE hosting layer SHALL return the declared content type, a safe attachment filename, `X-Content-Type-Options: nosniff`, and content whose byte size matches the displayed metadata.
5. IF a curated file is unavailable or fails its integrity check, THEN THE Terminal_Client SHALL label the file unavailable and suppress the download action rather than returning a placeholder file.

### Requirement 13: Verified System Status [P1]

**User Story:** As a user or operator, I want a terminal status screen based on observed values, so that I can distinguish a healthy live system from local or degraded operation.

#### Acceptance Criteria

1. WHEN a user opens `STATUS`, THE Terminal_Client SHALL request current system status and display BBS name, current session Handle or `Guest`, Board count, Thread count, message count, AI state, backend connectivity, server time, and application version when each value is verified.
2. THE API_Service SHALL calculate displayed community counts from current application data or verified maintained counters and SHALL include an observation timestamp.
3. IF any dependency or metric is unavailable, THEN THE API_Service SHALL return a null value and list the metric in `unavailable`, and THE Terminal_Client SHALL display `UNAVAILABLE` rather than zero or a healthy label.
4. THE Terminal_Client SHALL display `BACKEND ONLINE` only after a successful status response and SHALL display `LOCAL MODE - SAMPLE DATA` throughout Local_Mode.
5. THE status response SHALL distinguish `live`, `fallback`, and `unavailable` AI states and SHALL avoid exposing secrets, account identifiers, infrastructure addresses, or unnecessary model-provider metadata.

### Requirement 14: Responsive Terminal Design and Accessibility [P0]

**User Story:** As a desktop or mobile user with different input and access needs, I want a readable authentic terminal that remains easy to operate, so that nostalgia does not reduce usability.

#### Acceptance Criteria

1. THE Terminal_Client SHALL use near-black surfaces, phosphor-green primary text and borders, amber accents, soft green or off-white body text, muted-red errors, and cyan informational states with reusable design tokens.
2. THE Terminal_Client SHALL use a readable monospaced stack with JetBrains Mono, IBM Plex Mono, or Fira Code as preferred families and a system monospace fallback.
3. THE Terminal_Client SHALL meet WCAG 2.2 AA contrast requirements, including at least 4.5:1 for normal text and 3:1 for large text and meaningful control boundaries.
4. THE Terminal_Client SHALL support viewport widths from 320 CSS pixels through 1440 CSS pixels without loss of core functionality, obscured controls, or page-level horizontal scrolling; long terminal tokens may wrap or scroll within a labeled region.
5. THE Terminal_Client SHALL provide touch targets of at least 44 by 44 CSS pixels, visible keyboard focus, logical focus order, a skip link to main content, and keyboard operation for every core workflow.
6. THE Terminal_Client SHALL remain usable at 200% browser zoom and with user text spacing overrides without clipped actions or overlapping terminal content.
7. THE Terminal_Client SHALL provide text labels or accessible names for icon-only controls, associate validation with fields, and expose loading, empty, error, and confirmation states to assistive technology.
8. THE Terminal_Client SHALL use reusable components for TerminalWindow, TerminalHeader, TerminalPrompt, CommandHistory, ConnectionScreen, BoardList, BoardCard, MessageThread, MessageComposer, SysopPanel, SysopResponse, StatusPanel, ModerationQueue, GameWindow, and FileLibrary where the corresponding feature is enabled.
9. THE Terminal_Client SHALL keep CRT and cursor effects subordinate to readability and provide no broken navigation, inert buttons, placeholder menu items, or controls that only display a "coming soon" message.

### Requirement 15: Frontend Architecture and Credential-Free Local Mode [P0]

**User Story:** As a developer, I want a maintainable React application and a useful local mode, so that I can develop and demonstrate NIGHTLINE without exposing cloud credentials or requiring AWS access for every UI task.

#### Acceptance Criteria

1. THE Terminal_Client SHALL use React, TypeScript, Vite, Tailwind CSS, and React Router, with either xterm.js plus an accessible text alternative or a custom terminal-style React component.
2. THE Terminal_Client SHALL read the public API base URL, Local_Mode flag, and non-secret feature flags from validated environment-based build configuration and SHALL contain no hardcoded AWS account identifier, credential, secret, or private endpoint.
3. WHERE Local_Mode is enabled, THE Terminal_Client SHALL provide deterministic sample Boards, Threads, search, Sysop fallback, status, and posting behavior without AWS credentials and SHALL visibly label all such data as sample or local.
4. WHILE operating in Local_Mode, THE Terminal_Client SHALL persist local posts for the browser profile until the user resets local data and SHALL make the reset action explicit and confirmation-protected. WHERE Moderation_Enabled is active in Local_Mode, THE Terminal_Client SHALL persist local reports under the same reset behavior.
5. THE Local_Mode Sysop SHALL use the same grounding and citation rules as the backend Deterministic_Fallback and SHALL state when the sample data contains no matching information.
6. THE frontend production build SHALL provide working deep links for application routes through the hosting rewrite configuration and a useful not-found route with navigation back to the terminal.
7. THE repository SHALL separate frontend and backend source, configuration, dependencies, tests, and build commands while preserving a documented local development workflow.

### Requirement 16: Data Model, Access Patterns, and Pagination Integrity [P0]

**User Story:** As a backend developer, I want explicit entities and access patterns before key design, so that persistence remains simple, consistent, paginated, and safe under retries.

#### Acceptance Criteria

1. THE design document SHALL enumerate every read and write operation before specifying keys, including board listing, board detail, thread listing, thread reading, post creation, reply creation, search and search-structure maintenance, Sysop retrieval, P1 report creation, P1 moderator queue, P1 report review, status counts, and session resolution.
2. THE Repository SHALL represent Users with `userId`, `handle`, `createdAt`, `role`, and `status`; Boards with `boardId`, `name`, `description`, `createdAt`, and `status`; Posts with `postId`, `boardId`, `threadId`, `userId`, `handle`, `title`, `content`, `createdAt`, `updatedAt`, and `status`; Reports with `reportId`, `postId`, `reporterId`, `reason`, `status`, `createdAt`, `reviewedAt`, `reviewedBy`, and `version`; and Sessions with `sessionId`, `userId`, `createdAt`, and `expiresAt`.
3. THE Repository SHALL enforce the Root_Post and Reply invariants defined in Requirement 5 and SHALL persist no parent reply reference for either representation.
4. THE design document SHALL map each access pattern to a table or index, key condition, sort order, filter location, page size, authorization check, and expected item-size bound, and SHALL justify every GSI with a named access pattern.
5. THE Repository SHALL use conditional writes for session state, post state, report version, idempotency records, and review transitions so that invalid or concurrent updates cannot overwrite a newer valid state.
6. THE API_Service SHALL produce stable pagination without duplicates or omissions for an unchanged Board, Thread, or Bounded_Search result set, including when multiple items share a timestamp or relevance score, by using a complete deterministic sort key and an opaque cursor.
7. THE Repository SHALL validate root Board and Thread associations from stored records, SHALL derive Reply `boardId` and `threadId` from the stored root, and SHALL reject a client attempt to attach a reply to a different Board or another Reply.
8. THE design document SHALL prefer the minimum practical tables and indexes and SHALL identify any counter-maintenance or search approach, consistency behavior, failure recovery, and reconciliation method; the Bounded_Search design SHALL use only bounded DynamoDB Query operations for candidate retrieval within the Requirement 5 work ceilings, SHALL permit strongly consistent current-state resolution for the requested result page using bounded GetItem/BatchGetItem reads capped at the requested page size (maximum 50 Posts) with no hidden unbounded hydration, and SHALL document equal or lower per-request limits.
9. WHEN a Post is created or its searchable content changes, THE Repository SHALL write or update the corresponding search-structure entries; WHEN a Post becomes inactive or is deleted, THE Repository SHALL remove or mark the corresponding entries stale, and THE Bounded_Search SHALL resolve current Post state and exclude inactive Posts even when stale entries remain.

### Requirement 17: Backend Security, Validation, and Reliability [P0]

**User Story:** As an operator, I want a least-privilege backend with validated input and predictable failures, so that the public demo does not expose data or infrastructure through common attacks.

#### Acceptance Criteria

1. THE backend SHALL use Python AWS Lambda functions behind Amazon API Gateway, separated into handlers, Application_Services, Repositories, agents, tools, models, and tests.
2. THE API_Service SHALL enforce the exact configured browser origins through CORS, validate the `Origin` header on every cookie-authenticated state-changing request, use HTTPS-only deployment endpoints, and apply request schemas, field allowlists, bounded request rates, bounded execution times, and safe dependency-failure handling.
3. THE API_Service SHALL apply throttling of at most 10 post/reply creations per minute per session, at most 10 P1 report creations per minute per session while Moderation_Enabled is active, and 30 Sysop requests per hour per session, returning HTTP 429 and `Retry-After` when a limit is exceeded.
4. THE API_Service SHALL resolve authorization from server-side session, account state, and deployment configuration on each protected operation, SHALL restrict Guest_Sessions to non-privileged permissions, and SHALL prevent disabled or expired identities from creating content, reports, or Sysop requests.
5. THE NIGHTLINE infrastructure SHALL grant each function only the actions and resources required for its documented purpose, use encryption in transit and at rest, and avoid wildcard IAM actions or resources unless the user explicitly approves a documented exception.
6. THE NIGHTLINE configuration SHALL store any required secret, including a Demo_Access_Credential, in AWS Secrets Manager or SSM Parameter Store and SHALL keep secrets, session values, private content, and full AI conversations out of source control, build logs, and structured application logs.
7. THE API_Service SHALL return Safe_Errors for validation, authorization, throttling, timeout, and dependency failures and SHALL preserve committed data when a later response or notification step fails.
8. THE project SHALL pin or lock dependencies, run dependency vulnerability checks, and document remediation or explicit acceptance of unresolved high-severity findings before deployment.
9. THE backend SHALL emit structured logs containing timestamp, severity, request identifier, route, latency, outcome, and non-sensitive error code, with configurable log retention.

### Requirement 18: Performance, Availability Behavior, and Observability [P1]

**User Story:** As a demo user and operator, I want responsive pages and honest degraded behavior, so that the experience remains usable and diagnosable under normal demo load and dependency failures.

#### Acceptance Criteria

1. THE performance evaluation SHALL measure the production frontend build against engineering targets of median Lighthouse mobile Largest Contentful Paint of 2.5 seconds or less and Total Blocking Time of 200 milliseconds or less across three runs against the documented test environment, with CRT effects enabled by default.
2. WHEN the backend is warm and operating at 10 requests per second for five minutes with at most 20 concurrent clients, THE performance evaluation SHALL measure p95 latency against engineering targets of 500 milliseconds or less for board/thread reads and 750 milliseconds or less for post/reply writes, excluding documented cold starts and throttled requests.
3. WHEN a Sysop request exceeds the documented live-AI deadline, THE API_Service SHALL attempt Deterministic_Fallback within the same request and return a response or Safe_Error within the documented 15-second request bound.
4. THE NIGHTLINE project SHALL treat the numerical performance values in this requirement as engineering targets and bounded-behavior objectives rather than automatic release gates, and SHALL promote a target to a release gate only after explicit user approval.
5. WHEN a measured result misses a numerical performance target, THE NIGHTLINE project SHALL record the actual result and test environment, document the variance, and complete a review rather than declare an automatic milestone failure.
6. THE NIGHTLINE project SHALL treat security, authorization, data integrity, accessibility correctness, and honest fallback behavior as mandatory regardless of numerical performance-target outcomes.
7. THE Terminal_Client SHALL render cached or already retrieved content during a failed background refresh and label the data observation time and refresh failure.
8. THE backend SHALL publish or emit operational measurements for request count, error count, latency, throttling, Lambda failures, DynamoDB failures, Bedrock fallback, and tool-call outcomes without logging sensitive conversation content.
9. THE NIGHTLINE documentation SHALL define health checks, log lookup by request identifier, common failure diagnosis, and a rollback or redeployment path for frontend and backend.
10. THE NIGHTLINE documentation SHALL report actual performance results and the test environment and SHALL label unrun measurements as unrun.

### Requirement 19: AWS Infrastructure, Cost Controls, and Deployment Approval [P0]

**User Story:** As the AWS account owner, I want reviewable infrastructure and explicit cost and deployment controls, so that the project remains secure, affordable, and reversible.

#### Acceptance Criteria

1. THE project SHALL use AWS CDK with TypeScript for new infrastructure unless the design documents a specific reason CDK is impractical, and SHALL use Amplify Hosting for the frontend, Lambda and API Gateway for the backend, DynamoDB for persistence, Bedrock for live AI, and CloudWatch for operational telemetry.
2. THE deployment workflow SHALL run `cdk diff` or an equivalent CloudFormation change set and present the result before any deployment, and SHALL wait for explicit user approval before creating, modifying, or deleting AWS resources.
3. THE infrastructure configuration SHALL obtain the target account and Region from deployment configuration, avoid a hardcoded account identifier or assumed default Region, and use the standard AWS credential provider chain.
4. THE infrastructure SHALL apply the naming pattern `<project>-<env>-<purpose>` with lowercase letters, digits, and hyphens and tag every taggable resource with `Project`, `Environment`, `Owner=dines`, and `ManagedBy=cdk` or `ManagedBy=manual` as applicable.
5. THE design document SHALL inventory Amplify Hosting, API Gateway, Lambda, DynamoDB, Bedrock, CloudWatch, and any supporting resources with qualitative cost drivers, expected monthly cost ranges for the documented demo workload, hourly-charge warnings, and a teardown path.
6. THE project SHALL prefer serverless pay-per-use resources and SHALL exclude NAT Gateway, load balancers, provisioned databases, and OpenSearch from the MVP unless the user approves a documented requirement and cost.
7. WHEN infrastructure or configuration is created or changed with approval, THE deployment workflow SHALL verify the result with read-only API calls and report the observed state, Region, and any unverified items.
8. THE repository SHALL provide an infrastructure teardown path that preserves or exports required data according to an explicit user choice before deletion.

### Requirement 20: Automated Tests and Correctness Properties [P1]

**User Story:** As a maintainer, I want unit, integration, end-to-end, contract, accessibility, and property-based tests, so that core behavior remains correct as features and AI workflows evolve.

#### Acceptance Criteria

1. THE backend test suite SHALL use pytest and THE frontend test suite SHALL use a documented TypeScript-compatible unit framework plus a browser E2E framework, with single-run CI commands that do not enter watch mode.
2. THE test suite SHALL include unit tests for command parsing and round trips, Handle validation, post validation, game hints, fallback response determinism, safe error mapping, and moderation state transitions.
3. THE test suite SHALL include API contract tests for every endpoint, success schema, Safe_Error envelope, authorization class, validation boundary, pagination response, and Demo_Account enablement and credential behavior.
4. THE property suite SHALL verify that every generated valid Root_Post and Reply satisfies the Requirement 5 invariants and is associated with an existing active Board and, for a Reply, the stored root Thread.
5. THE property suite SHALL verify that repeated reads of an unchanged Board, Thread, or Bounded_Search result set produce the documented total order with no duplicate identifiers, including timestamp or relevance ties.
6. THE property suite SHALL verify that only active Moderator identities can list or update reports across generated role, account-status, and session-state combinations while Moderation_Enabled is active and that no identity can list or update reports while Moderation_Enabled is disabled.
7. THE property suite SHALL verify that repeated create requests with the same actor, operation, and Idempotency_Key produce one stored result and equivalent public responses.
8. THE property suite SHALL verify that traversing all pages of an unchanged result set yields each expected item exactly once, a null final cursor, and no cross-page duplicates.
9. THE AI test suite SHALL use mocks or recorded non-sensitive fixtures for property and unit tests, limit live-service integration tests to representative cases, and verify citations, no-match honesty, tool bounds, and prompt-injection resistance.
10. THE P0 E2E suite SHALL cover guest entry, visible and command-driven navigation, board reading, posting, replying, search, Sysop citations in live-or-fallback mode, logout, mobile layout, and keyboard access without depending on moderation. WHERE Moderation_Enabled is active, THE P1 E2E suite SHALL additionally cover report creation and authorized moderation review.
11. THE project SHALL document exact test commands and report which checks were actually executed, passed, failed, or not run before claiming a milestone complete.

### Requirement 21: Kiro Specs, Steering, Hooks, and Specialist Agent [P1]

**User Story:** As a developer using Kiro, I want durable project guidance and focused automation, so that future work follows NIGHTLINE's product, architecture, UI, and security conventions without unnecessary complexity.

#### Acceptance Criteria

1. THE project SHALL maintain `.kiro/specs/nightline/requirements.md`, `.kiro/specs/nightline/design.md`, and `.kiro/specs/nightline/tasks.md`, with requirements completed before design and design completed before implementation tasks.
2. THE project SHALL provide steering files `.kiro/steering/product.md`, `.kiro/steering/architecture.md`, `.kiro/steering/coding-standards.md`, `.kiro/steering/ui-design.md`, and `.kiro/steering/security.md` containing current project-specific conventions rather than generic duplicated advice.
3. THE project SHALL provide supported Kiro hooks for frontend formatting and linting, TypeScript type checking, backend pytest execution, API contract validation, and security-sensitive review of authentication, authorization, IAM, AI tools, and secret handling.
4. THE hooks SHALL use single-run commands, identify their file or task triggers, avoid deployment and destructive operations, and report failures to the developer.
5. THE project SHALL provide `.kiro/agents/nightline-specialist.md` as a custom agent covering BBS concepts, terminal UI, AWS architecture, Sysop workflows, project conventions, security review, and unnecessary-complexity review.
6. THE NIGHTLINE specialist agent SHALL direct implementation toward existing Application_Services and SHALL flag generic-forum features, generic-chatbot behavior, mock-only P0 posting, unverified claims, and P2 work that threatens P0 delivery.

### Requirement 22: Optional MCP Adapter [P2]

**User Story:** As a developer, I want an optional MCP interface over NIGHTLINE capabilities, so that trusted tools can use the same validated community services without creating a second source of truth.

#### Acceptance Criteria

1. WHERE MCP is enabled, THE MCP adapter SHALL expose `list_boards`, `search_posts`, `get_thread`, and `summarize_board` using the same Application_Services and validation rules as the HTTP and Sysop interfaces. WHERE MCP is enabled and Moderation_Enabled is active, THE MCP adapter SHALL also expose the P1 `flag_post` tool under the same rules.
2. THE MCP adapter SHALL use the configured application persistence and SHALL contain no independent seed data, duplicate business rules, direct unvalidated table access, or separate moderation store.
3. WHEN an MCP tool receives invalid input or exceeds result bounds, THE MCP adapter SHALL return a structured safe error and preserve application data.
4. WHERE Moderation_Enabled is active, WHEN `flag_post` is invoked through MCP, THE MCP adapter SHALL require an explicit authorized caller, Post identifier, and reason, then return the same idempotent report result as the application service.
5. THE MCP adapter SHALL be independently disableable, and any MCP failure SHALL leave P0 and P1 HTTP workflows operational.

### Requirement 23: Documentation, Local Development, and Demo Readiness [P1]

**User Story:** As a new developer or evaluator, I want accurate setup and demo documentation, so that I can run the project locally, deploy it with approval, and verify the complete experience without guessing.

#### Acceptance Criteria

1. THE README SHALL document prerequisites, supported tool versions, AWS permissions, Region and model configuration, environment variables, backend deployment, frontend deployment, database initialization, seed execution, local development, test commands, troubleshooting, and teardown.
2. THE repository SHALL provide example environment files containing placeholders only, a `.gitignore` for secrets and build artifacts, an open-source LICENSE, API documentation, sample data documentation, and an architecture diagram.
3. THE documentation SHALL distinguish verified behavior from planned behavior and SHALL identify which features require AWS, which work in Local_Mode, and which optional P2 features are disabled.
4. THE documentation SHALL include a Bedrock model-verification procedure that discovers the exact available model identifier for the target account and Region and SHALL permit only verified model identifiers to be configured or reported as available.
5. THE documentation SHALL include a guided P0 demonstration script with a three-minute timer covering connection and guest entry, TECH_TALK exploration, publication, a grounded Sysop answer with citations, and a brief architecture and Kiro workflow summary. WHERE Moderation_Enabled is active, THE documentation SHALL provide an optional P1 demonstration extension covering flag and moderator review without changing P0 acceptance.
6. THE README SHALL document explicit Demo_Account enablement, the server-side Handle allowlist and handle-to-role mapping, separate non-privileged and privileged demo modes, and approved secret configuration for the Demo_Access_Credential, and SHALL state that Demo_Account access is disabled when configuration is absent and Guest_Sessions cannot receive privileged roles. THE documentation SHALL keep Demo_Access_Credential values out of frontend build variables, example environment files, and published documentation.
7. WHEN the demonstration uses Deterministic_Fallback, THE presenter instructions SHALL identify the fallback mode honestly and show that the answer still comes from current application Posts.
8. THE project documentation SHALL include a proposed top-level structure covering frontend, backend handlers/services/repositories/agents/tools/models/tests, infrastructure, sample-data, docs, `.kiro`, README, LICENSE, and `.gitignore`, adapted to the implemented repository.

### Requirement 24: Scope Control, Risks, and Milestone Acceptance [P0]

**User Story:** As the product owner, I want explicit priorities, fallbacks, and milestone evidence, so that a polished reliable core ships before optional features.

#### Acceptance Criteria

1. THE task plan SHALL schedule all P0 requirements before P1 implementation and all P1 requirements before P2 implementation unless a dependency is documented and approved.
2. THE task plan SHALL give every task a small independently reviewable outcome, requirement references, files or components affected, validation command or inspection method, and a rollback or correction path.
3. THE design document SHALL include a risk register covering Bedrock model access and identifier verification, service quotas, usage cost, DynamoDB access-pattern or pagination defects, prompt injection, xterm accessibility and mobile behavior, seed-data credibility, scope expansion, and deployment permissions, with an owner-visible fallback for each risk.
4. THE milestone review SHALL verify the P0 path against a production build or deployed environment before P2 work begins and SHALL preserve a working milestone through version control without committing secrets or generated dependencies.
5. IF a P2 feature introduces a P0 or P1 regression, THEN THE project team SHALL disable or remove the P2 feature from the active milestone and restore the last verified behavior.
6. THE final project report SHALL list implemented requirements, test evidence including actual performance results and the test environment, deployment observations, known limitations, unavailable metrics, unrun measurements labeled unrun, and remaining risks without claiming unexecuted deployment, AI, security, accessibility, performance, or test success.

## API Contract

The following contract is normative for Requirement 6. `Post` means the public representation containing `postId`, `boardId`, `threadId`, `handle`, nullable `title`, `content`, `createdAt`, `updatedAt`, and public `status`. For a Root_Post, `threadId` equals `postId` and `title` is non-null. For a Reply, `threadId` is the root `postId`, `boardId` matches the stored root, and `title` is null. Neither public representation contains a parent reply reference or internal key. `Page` means `{items, hasMore, nextCursor}`. Collection-specific item names are shown below. All timestamps use RFC 3339 UTC strings. All identifiers are bounded strings. Public responses exclude `userId`, session identifiers, credential hashes, Demo_Access_Credential values, internal keys, and database metadata.

### Common Envelopes

Success responses use the resource shapes below. Safe_Errors use:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "A safe actionable message",
    "requestId": "request-identifier",
    "fields": {
      "fieldName": "Field-specific guidance"
    }
  }
}
```

`fields` is optional. A 429 or retryable 503 includes `Retry-After` when a retry time is known. A response may include a safe request identifier header using the same value as the envelope.

### Session Support Endpoints

| Method and path | Purpose and authorization | Request | Success and errors |
|---|---|---|---|
| `POST /sessions` | Create a guest or explicitly enabled configured demo session; public; Demo_Account access disabled unless server configuration enables it | JSON `{handle,accountType,demoCredential?}` where `accountType` is `guest` or `demo`; `demoCredential` is required only for privileged demo access | 201 `{session:{handle,role,expiresAt}}`; establishes the Session_Credential through the approved secure browser mechanism; 400, 403, 409, 429, 503 |
| `GET /sessions/current` | Restore the active identity; valid session | No body | 200 `{session:{handle,role,expiresAt}}`; 401, 503 |
| `DELETE /sessions/current` | Invalidate the active session; valid session | No body | 204 with empty body and cleared browser credential; 401, 503 |

`POST /sessions` SHALL ignore any client-supplied role, `userId`, or claims. A demo session requires a Handle explicitly allowlisted in server-side configuration, and its role comes only from the server-side handle-to-role mapping. Non-privileged demo access may be separately enabled without a Demo_Access_Credential; privileged demo access requires the valid deployment-configured credential. Missing or invalid demo configuration or credential, or a Handle outside the allowlist, returns the same non-revealing safe HTTP 403 error semantics without disclosing valid Handles or roles. `demoCredential` is a sensitive request-only value and must be excluded from logs, browser persistence, URLs, and API responses.

### Community and System Endpoints

Report creation, moderation queue/review endpoints, and the Sysop `flag_post` tool are P1 capabilities available only when Moderation_Enabled is active. They are not part of P0 acceptance.

| Method and path | Purpose and authorization | Request | Success and errors |
|---|---|---|---|
| `GET /boards` | List active Boards and verified activity; public | No body | 200 `{boards:[{boardId,name,description,threadCount,messageCount,latestActivityAt}],unavailable:[...]}`; 429, 503 |
| `GET /boards/{boardId}` | Read one active Board; public | Path `boardId` | 200 `{board:{boardId,name,description,threadCount,messageCount,latestActivityAt}}`; 400, 404, 429, 503 |
| `GET /boards/{boardId}/posts` | Read a page of root discussions; public | Query `cursor?`, `limit?` default 20 maximum 50 | 200 `{posts:[Post],page:Page}`; 400, 404, 429, 503 |
| `GET /posts/{postId}` | Read a Root_Post and a page of replies using the root post identifier; public | Path root `postId`; query `cursor?`, `limit?` default 50 maximum 100 | 200 `{post:Post,replies:[Post],page:Page}`; 400 including a Reply identifier, 404, 429, 503 |
| `POST /posts` | Create a Root_Post discussion; active session | Header `Idempotency-Key`; JSON `{boardId,title,content}` | 201 `{post:Post}`; 400, 401, 404, 409, 413, 429, 503 |
| `POST /posts/{postId}/replies` | Create a root-level Reply using the root post identifier; active session; reply-to-reply unsupported | Path root `postId`; header `Idempotency-Key`; JSON `{content}` | 201 `{post:Post}`; 400 including a Reply identifier, 401, 404, 409, 413, 429, 503 |
| `GET /search` | Bounded_Search over Active_Posts using bounded DynamoDB Query operations; public | Query `q` 2-100 characters, `boardId?`, `cursor?`, `limit?` default 20 maximum 50 | 200 `{results:[{postId,boardId,threadId,handle,title,excerpt,createdAt}],page:Page,search:{partial:boolean,truncated:boolean,reason:string\|null}}`; 400, 429, 503 |
| `POST /sysop/chat` | Ask a grounded Sysop question; active session; `flag_post` behavior requires P1 Moderation_Enabled | JSON `{question,boardId?,threadId?}` with question 1-1,000 characters and root `threadId` when supplied | 200 `{answer,mode,citations:[{boardId,threadId?,postId?,label}],observedAt,availability}` with root `threadId` and specific `postId` in Citations when applicable; 400, 401, 409, 413, 429, 503 |
| `POST /posts/{postId}/report` | P1; Moderation_Enabled required; flag a Post for human review; active session | Header `Idempotency-Key`; JSON `{reason}` 10-500 characters | 202 `{report:{reportId,postId,reason,status,createdAt}}`; 400, 401, 404, 409, 413, 429, 503 |
| `GET /moderation/reports` | P1; Moderation_Enabled required; read the human review queue; Moderator only | Query `status?` as `open` or `reviewed`, `cursor?`, `limit?` default 20 maximum 50 | 200 `{reports:[{reportId,postId,boardId,handle,reason,status,createdAt,reviewedAt,version}],page:Page}`; 400, 401, 403, 429, 503 |
| `PATCH /moderation/reports/{reportId}` | P1; Moderation_Enabled required; mark an open report reviewed; Moderator only | JSON `{status:"reviewed",version}` | 200 `{report:{reportId,postId,status,reviewedAt,version}}`; 400, 401, 403, 404, 409, 413, 429, 503 |
| `GET /system/status` | Read observed application status; public, session-aware | No body | 200 `{bbsName,sessionHandle,counts:{boards:number|null,threads:number|null,messages:number|null},ai:{status,checkedAt},backend:{status},serverTime,version,unavailable:[...]}`; 429, 503 |

A thread-read or reply-creation request that supplies a Reply identifier SHALL return HTTP 400 with a Safe_Error directing the client to use the Reply's public `threadId` as the root post identifier. For search responses, `search.partial` indicates that the bounded work prevented exhaustive coverage, `search.truncated` indicates that a result bound limited the returned candidates, and `reason` is a safe non-sensitive explanation or null.

## Planning Inputs for Design

These inputs guide later design and do not authorize resource creation.

### Proposed Repository Areas

```text
frontend/                 React, TypeScript, Vite, Tailwind, UI and frontend tests
backend/
  handlers/               API transport adapters
  services/               Shared application use cases
  repositories/           DynamoDB and local persistence adapters
  agents/                 Sysop orchestration and prompts
  tools/                  Validated Sysop tool adapters
  models/                 API and domain models
  tests/                  pytest unit, property, contract, integration tests
infrastructure/          AWS CDK TypeScript application
sample-data/             Original deterministic seed discussions and library files
docs/                    Architecture, API, deployment, operations, demo
.kiro/
  specs/nightline/        requirements.md, design.md, tasks.md
  steering/               product, architecture, coding, UI, security
  hooks/                  Supported single-run quality hooks
  agents/                 NIGHTLINE specialist custom agent
README.md
LICENSE
.gitignore
```

### AWS Resources and Qualitative Cost Drivers

| Resource | Purpose | Main cost driver and control |
|---|---|---|
| Amplify Hosting | Frontend build, hosting, and delivery | Build minutes, stored assets, and data transfer; keep media and downloadable assets small |
| API Gateway | Public HTTPS API | Request count and data transfer; bounded pages and throttling |
| AWS Lambda | Python API and Sysop execution | Requests, duration, memory, and cold starts; modest memory, bounded deadlines, no VPC by default |
| DynamoDB | Users, Boards, Posts, Reports, Sessions, idempotency records, and search/access entries | Reads, writes, storage, backups, and optional indexes; minimal indexes, bounded pagination, bounded Query candidate retrieval, and bounded current-state hydration |
| Amazon Bedrock | Live Sysop inference | Model-specific input and output token usage; concise responses, bounded retrieval, explicit fallback |
| CloudWatch | Logs and operational measurements | Ingestion, storage, metrics, and retention; structured minimal logs and finite retention |
| Secrets Manager or SSM Parameter Store, if needed | Runtime secret storage | Secret count and API calls; prefer IAM and avoid unnecessary third-party secrets |
| NAT Gateway, load balancer, provisioned database, OpenSearch | Excluded from MVP | Hourly or provisioned charges require separate approval and a documented need |

The design must provide a current, source-backed expected monthly range for the documented demo workload before any billable resource is created. No resource creation is implied by this requirements document.

### Initial Risk and Fallback Register

| Risk | Required fallback or control |
|---|---|
| Exact Bedrock model identifier or account access is unavailable | Verify through the target account and Region; retain real-data Deterministic_Fallback and honest AI status |
| Bedrock latency, quota, or token cost exceeds the demo budget | Bound context and tool calls, use concise responses, and switch to Deterministic_Fallback |
| DynamoDB key design causes duplicates, unbounded reads, or stale search entries | Finalize access patterns first, use complete sort keys and opaque cursors, use bounded Query candidate retrieval with bounded GetItem/BatchGetItem current-state hydration, partial-result disclosure, and current-status checks, and run pagination properties |
| Demo configuration or credential exposes privileged access | Keep demo access disabled unless explicitly configured, require a server-side Handle allowlist and role mapping plus the approved secret for privileged access, and return non-revealing safe 403 responses |
| Prompt injection appears in a Post or question | Separate instructions from data, allowlist tools, bound retrieval, and test direct and stored injection |
| xterm.js behavior is weak on mobile or assistive technology | Use a custom terminal-style React component or provide an equivalent accessible text interface |
| Seed content makes the community feel artificial | Use original varied technical discussions, distinct timestamps and Handles, and honest empty states |
| Optional game, library, MCP, or advanced AI delays P0 | Enforce priority gates and disable the optional feature without changing the verified core |
| AWS deployment permission or service failure | Validate locally, use `cdk diff`, obtain approval, and retain a Local_Mode demonstration |
| Public write endpoints are abused | Use secure sessions, validation, idempotency, throttling, and safe logs; use moderator-only review when P1 moderation is enabled |
