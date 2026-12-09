# herdr-desk

A rex plugin (`rex/desk.lua`, see `docs/rex.md`). Every host call goes
through the `Host` interface in `src/host.ts`. Prompts are markdown under
`prompts/`. Repos only add `.herdr-desk.json`. The daemon discovers open
rex sessions and remembered roots — do not hard-code repo lists in this
package.
