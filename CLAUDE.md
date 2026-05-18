# Study Assistant

This is a Claude Code skill system. The entry point is `/study`.

## Quick start
Type `/study` to begin. The system handles everything from there — onboarding, file ingestion, teaching, testing, and progress tracking.

## Architecture
- **Hub** (`SKILL.md`) — entry point, dashboard, routing
- **Ingest** (`skills/ingest/SKILL.md`) — PDF/PPTX conversion to study units
- **Learn** (`skills/learn/SKILL.md`) — interactive teaching with checkpoints
- **Test** (`skills/test/SKILL.md`) — comprehensive assessment with remediation

## Data
All study data lives in `./Brain/` — Markdown files on disk. No cloud, no database.

## Commands
- `/study` — open the dashboard (or start onboarding if first time)
- `/study ingest <file>` — ingest study material
- `/study learn <chapter>` — study a specific chapter
- `/study test <chapter>` — take a test on a chapter

## Rules
- Never modify files in `Brain/` directly — always go through lib modules
- Never invent content not in the student's source material
- All state writes are lock-protected and atomic
- Run `npm test` before committing changes (552 tests must pass)
