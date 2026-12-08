## Claude Code links

`AGENTS.md` and `.agents/skills/` are the sources of truth. Claude Code reads them through symlinks:

- `CLAUDE.md` links to `AGENTS.md`.
- `.claude/skills/<name>` links to `../../.agents/skills/<category>/<name>`, one per skill. Claude Code only discovers flat `.claude/skills/<name>/SKILL.md` directories, so the categorized layout needs a link per skill.

When adding, renaming, moving, or removing a skill, update its link in the same change:

```sh
ln -s ../../.agents/skills/<category>/<name> .claude/skills/<name>
```

`find .claude/skills -xtype l` lists broken links; it prints nothing when every link resolves.

## Auto memory

`.claude/settings.json` sets `autoMemoryEnabled: false`, so Claude Code neither reads nor writes its per-project memory here. Durable guidance belongs in `AGENTS.md`, skills, or the docs they link to.
