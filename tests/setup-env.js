"use strict";

// Tests must not depend on the developer's shell: a production NODE_ENV/LLMPROXY_ENV makes the
// inbound API-key gate fail closed (503) in tests that build the app without a key.
for (const key of ["NODE_ENV", "LLMPROXY_ENV", "LLMPROXY_RUNTIME_PROFILE"]) delete process.env[key];
