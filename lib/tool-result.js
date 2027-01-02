'use strict';
// The envelope every tool call answers in, and the one shape hal2Api reads: `ok` decides,
// then `content` (an MCP content array, passed through verbatim) or `text` (a JSON string,
// or plain text for the few tools that produce it), and `code`/`message` on failure.
//
// Defined once because every dispatcher of the Event handler produces it, and a hand-typed
// copy per dispatcher is how two files drift until one of them answers a shape the caller
// does not read.

const toolOk  = text    => ({ ok: true, text: text });
// A built-in tool's answer. One with an `error` is a refusal — no such device, nothing to command —
// and carries isError, which the MCP route passes on. `ok` stays true: flows behind hal2Api read
// the error in the result, as they always have.
const toolJson = answer => Object.assign(toolOk(JSON.stringify(answer)), answer && answer.error ? { isError: true } : {});
const respond = result  => ({ ok: true, content: result.content });
const rpcErr  = (code, message) => ({ ok: false, code: code, message: message });

// JSON-RPC's "method not found", which is what an unknown tool name is. One answer for a name
// in neither registry, built-in or flow tools, so a caller cannot tell which one it missed.
const unknownTool = name => rpcErr(-32601, 'Unknown tool: ' + name);

module.exports = { toolOk, toolJson, respond, rpcErr, unknownTool };
