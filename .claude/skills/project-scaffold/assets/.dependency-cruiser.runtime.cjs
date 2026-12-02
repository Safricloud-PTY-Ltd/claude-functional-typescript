/* Runtime reachability. `pnpm deps` runs it after .dependency-cruiser.cjs.
 *
 * core-is-pure and ui-is-the-edge check only direct imports. A domain's barrel may re-export
 * its shell or its ui, so core could still call I/O, and core or shell could still load React,
 * through another domain's public import (`#queues`, `#greeting`). This pass drops type-only
 * edges (tsPreCompilationDeps: false), because importing a type through a barrel runs nothing,
 * and fails each such rule's `from` module when its `to` is reachable at runtime.
 * Reachability is per module, not per export, so from core a domain whose barrel re-exports a
 * shell/ gives types only: even a pure function from its core/ fails here, and comes in as a
 * parameter wired by app/ instead (see code-standards, Imports). The main config keeps
 * type-only edges, which its own rules need. Found in review downstream
 * (Safricloud-PTY-Ltd/genesys-userconfig-editor#2, round 8; claude-functional-typescript#45),
 * and for ui/ in review of claude-functional-typescript#46.
 */
const base = require('./.dependency-cruiser.cjs');

const rule = (name) => base.forbidden.find((forbidden) => forbidden.name === name);
const pure = rule('core-is-pure');
const edge = rule('ui-is-the-edge');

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
    {
      name: 'ui-is-the-edge-at-runtime',
      comment:
        'No ui/ module is reachable from core/ or shell/ through runtime imports, barrels included',
      severity: 'error',
      from: edge.from,
      to: { ...edge.to, reachable: true },
    },
  ],
  options: { ...base.options, tsPreCompilationDeps: false },
};
