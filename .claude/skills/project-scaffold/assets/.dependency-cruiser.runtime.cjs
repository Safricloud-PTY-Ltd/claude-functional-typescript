/* Runtime reachability. `pnpm deps` runs it after .dependency-cruiser.cjs.
 *
 * core-is-pure checks only core's direct imports. A domain's barrel may re-export its shell, so
 * core could still call I/O through another domain's public import (`#queues`). This pass drops
 * type-only edges (tsPreCompilationDeps: false), because importing a type through a barrel runs
 * nothing, and fails any core module from which a shell/ or app/ module is reachable at runtime.
 * The main config keeps type-only edges, which its own rules need. Found in review downstream
 * (Safricloud-PTY-Ltd/genesys-userconfig-editor#2, round 8; claude-functional-typescript#45).
 */
const base = require('./.dependency-cruiser.cjs');

const pure = base.forbidden.find((rule) => rule.name === 'core-is-pure');

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'core-reaches-no-shell-at-runtime',
      comment:
        'No shell/ or app/ module is reachable from core/ through runtime imports, barrels included',
      severity: 'error',
      from: pure.from,
      to: { ...pure.to, reachable: true },
    },
  ],
  options: { ...base.options, tsPreCompilationDeps: false },
};
