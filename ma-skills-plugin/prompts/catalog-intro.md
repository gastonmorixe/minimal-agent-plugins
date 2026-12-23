## Skills available this session

Use `Skill` with `read` and the name of a skill to load it. A skill is at `<root>/<name>/SKILL.md`.

A skill in a project root does not run its `scripts/register.ts` at session start. This release has no approval step for project skills. The plugin loads no tools from that script. A skill in `~/.agents/skills` loads its script.
