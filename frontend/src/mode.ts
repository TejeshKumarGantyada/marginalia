/** True in the server-less site build (`npm run build:site`): books come from .marginalia files and
 *  everything is kept in this browser. False when the reader is served by the Python backend. */
export const LOCAL = import.meta.env.MODE === "site";
