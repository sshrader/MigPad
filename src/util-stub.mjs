// Browser stand-in for Node's util. The code that asks for it only runs when TextDecoder is missing, which never happens in a browser.
export const TextDecoder = globalThis.TextDecoder;
export const TextEncoder = globalThis.TextEncoder;
export default { TextDecoder, TextEncoder };
