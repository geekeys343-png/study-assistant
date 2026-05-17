---
name: study
description: >
  Hub skill for the Study Assistant system. Entry point for all study workflows.
  Routes to ingest, learn, and test spokes based on user intent.
  Invoke with /study to start a study session.
---

# Study Assistant Hub

> **Implementation status:** Placeholder — full hub routing logic implemented in Task 5.

This skill is the `/study` entry point. On invocation it will:
1. Read the active-session.md to detect any interrupted session.
2. Parse the user's intent (ingest / learn / test / status).
3. Delegate to the appropriate spoke skill.
