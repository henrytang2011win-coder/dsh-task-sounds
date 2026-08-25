/**
 * dsh-task-sounds — host half.
 *
 * Pure-client plugin: the host contributes nothing. The browser half ships
 * through `exports["./client"]` and is discovered from the package.json
 * `dsh.client` declaration (see @deepseek-ai/dsh-client-modules).
 *
 * The empty `apply` exists so the loader entry resolves; all behavior lives
 * in `client/client.js`.
 */
export function apply() {}
