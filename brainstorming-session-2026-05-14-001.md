---
stepsCompleted: [1, 2, 3, 4]
session_active: false
workflow_completed: true
inputDocuments: []
session_topic: 'Designing a single study workflow skill — from file ingestion to mastery confirmation — that becomes a personal learning management system'
session_goals: 'Map the complete study-one-topic process, then brainstorm the best design for a Claude Code skill that supports every step'
selected_approach: 'ai-recommended'
techniques_used: ['Morphological Analysis', 'What If Scenarios', 'Reverse Brainstorming']
ideas_generated: [22]
context_file: ''
---

# Brainstorming Session Results

**Facilitator:** beeba
**Date:** 2026-05-14

## Session Overview

**Topic:** Designing a single "study one topic" skill/workflow that turns file-based course materials into an interactive, tracked learning experience.

**Goals:** Brainstorm the best architecture, features, and design decisions for a Claude Code study skill that handles:
- File organization by subject/board/chapter
- PDF/PowerPoint ingestion and Markdown conversion
- Decomposition of material into self-contained learning units
- Concept-by-concept teaching with woven-in checkpoint questions
- Comprehensive end-of-session testing (multi-format)
- Persistent knowledge base ("Brain") with notes, concepts, session logs, and progress tracking
- Session continuity across study sessions

### Session Setup

**What we know so far from initial discovery:**

1. **Organize** — Prompt for subject, board/course, chapter. Determines library save path.
2. **Ingest & Convert** — Load PDFs/PowerPoints, convert to working Markdown.
3. **Decompose** — Break material into self-contained learning units. Present roadmap.
4. **Learn Loop** (per unit):
   - Explain & summarize
   - Checkpoint questions (2-4, format matches content type)
   - Pass? Next unit. Struggle? Go deeper, retry.
   - Mark unit complete on checklist
5. **Comprehensive Test** — Full mixed-format assessment across all units.
6. **Save to Brain** — Organized library saves:
   - Clean converted notes
   - Concept map with insights
   - Session log
   - Progress checklist (where you stopped, what's next)
7. **Session Continuity** — Next session loads progress, picks up where you left off.

**Context:** Business studies across multiple subjects (marketing, finance, strategy, accounting, etc.). Needs to flex across conceptual, analytical, and problem-solving content.

## Technique Selection

**Approach:** AI-Recommended Techniques
**Analysis Context:** Study workflow skill design with focus on system architecture and feature completeness

**Recommended Techniques:**

- **Morphological Analysis (structured):** Systematically explore all design options for each workflow component — find combinations beyond the obvious
- **What If Scenarios (creative):** Push past functional design into exceptional features by breaking constraints and exploring radical possibilities
- **Reverse Brainstorming (creative):** Stress-test the design by finding every way it could fail, then turn failures into requirements

**AI Rationale:** This sequence moves from systematic exploration (divergent but structured) → creative expansion (break boundaries) → defensive hardening (bulletproof the design). Covers both "what should we build" and "what could go wrong."

## Phase 1: Morphological Analysis Results

### Design Principles
1. **Working First, Smart Later** — simplest useful version first, sophistication layered on after basic flow works end to end
2. **Event-Driven Studying** — every session has a trigger (quiz, exam). The event anchors everything.

### Architecture
- **Hub & Spoke Router** — `/study` is the front door, reads state, shows active goals, routes to independent sub-skills
- **Smart Hub, Simple Guts** — state lives in files (progress.md, registry.md), no state machine

### Component Designs

**Organize:**
- [Organize #1] Adaptive Hybrid Classification — reads files + learns your patterns over time
- [Organize #2] Dual-Layer Learning Memory — Claude memory for fast access, registry.md as source of truth
- [Organize #3] Content-First Classification — ingest files first, propose classification from content, you confirm

**Ingest & Convert:**
- [Ingest #1] Smart Extraction & Reorganization — reorganizes for learner comprehension (glossary, TOC, grouped tables, key terms)
- [Ingest #2] Layered Visual Handling — simple visuals reconstructed in MD, complex ones described + original saved
- [Ingest #3] Intelligent Multi-File Synthesis — merges where sources agree, flags contradictions with attribution

**Decompose:**
- [Decompose #1] Adaptive Granularity — unit size matches cognitive load, not document structure
- [Decompose #2] Smart Linear Ordering — follows material order, fixes dependency problems automatically
- [Decompose #3] Progress-Aware Roadmap — flags units you've encountered before from Brain history

**Learn Loop:**
- [Learn #1] Contextual Connected Explanation — bridges new concepts to what you already know
- [Learn #2] Micro-Macro Question Rhythm — quick checks after key points, bigger questions after the unit
- [Learn #3] Adaptive Mistake Response — diagnoses error type, responds accordingly, tags shaky concepts
- [Learn #4] Goal-Driven Navigation — progress shown against specific quiz/exam goal

**Comprehensive Test:**
- [Test #1] Simulated Exam Format — mirrors actual exam format (learns from real exams you feed it)
- [Test #2] Exam Pattern Learning — builds professor/class profiles over time from real exam papers
- [Test #3] Two-Pass Assessment — balanced dress rehearsal first, weakness-targeted remediation if needed

**Save to Brain:**
- [Brain #1] Full Session Package — notes, concepts, progress, exam patterns, session summary
- [Brain #2] Layered Structure with Session History — living docs at chapter level, dated session snapshots

**Session Continuity:**
- [Continuity #1] Goal-Bound Sessions — sessions tied to specific quiz/exam, stay active until passed/closed
- [Continuity #2] Clean Resume — drops right back where you left off, no warmup overhead

## Phase 2: What If Scenarios Results

**All validated as valuable, all parked for post-v1:**
- [What If #1] Study time tracking per concept — plan sessions based on content type
- [What If #2] Auto-generated flashcards — quick review on the go
- [What If #3] Confidence scoring — "82% ready, spend 15 more min on pricing"
- [What If #4] Collaborative study — shared questions, peer teaching
- [What If #5] Subject-adapted pedagogy — teaching style matches the discipline

## Phase 3: Reverse Brainstorming Results

### Critical Risk — Context Limits
**Problem:** Large file sets (200+ pages) will exceed conversation context.
**Solution:** Two-phase architecture. Ingest spoke processes files and saves to disk in its own session. Learn spoke starts fresh, loads only the current unit from saved files. Hub & spoke design already supports this naturally.

### Design Philosophy Risks
**Problems:** Questions too easy, setup too slow, Brain folder gets messy, explanations diverge from professor.
**Solution:** Design Principle #3 — "If it feels like overhead, simplify it." Every component defaults to simplest useful version. Stick to source material terminology. Setup should take under 2 minutes before actual learning begins.

### Design Principles (Final)
1. **Working First, Smart Later** — simplest useful version, sophistication layered after
2. **Event-Driven Studying** — every session anchored to a specific quiz/exam
3. **If It Feels Like Overhead, Simplify It** — would you rather just read the PDF? Then this step is too heavy

## Future Feature Backlog
- Study time tracking per concept
- Auto-generated flashcards
- Confidence scoring with time-to-ready estimates
- Collaborative study mode
- Subject-adapted teaching pedagogy
- Smart hub advisor recommendations

## Idea Organization and Prioritization

### Thematic Organization

**Theme 1: Intelligent Ingestion Pipeline**
- Content-first classification that learns your patterns
- Smart extraction that reorganizes messy slides for comprehension
- Multi-file synthesis with contradiction flagging
- Layered visual handling (reconstruct simple, preserve complex)
- Two-phase architecture to handle context limits

**Theme 2: Adaptive Learning Engine**
- Adaptive unit decomposition matched to cognitive load
- Contextual explanations bridged to existing knowledge
- Micro/macro question rhythm woven into learning
- Adaptive mistake diagnosis (not just right/wrong)

**Theme 3: Assessment System**
- Exam pattern learning from real exam papers over time
- Two-pass: dress rehearsal then targeted remediation
- Shaky concept tagging flows from learn loop into test

**Theme 4: Persistent Knowledge System (Brain)**
- Living documents + frozen session snapshots
- Dual-layer memory (Claude memory + registry file)
- Subject/Course-Professor/Chapter folder structure
- Full session packages with study diary summaries

**Theme 5: System Architecture**
- Hub & spoke with `/study` as the front door
- Goal-bound sessions tied to specific quizzes/exams
- Clean resume, no overhead
- Spokes are independent, hub reads file-based state

### Prioritization Results — v1 Build Order

1. **Hub + Ingest spoke** — get files in, converted, organized. Useful standalone.
2. **Learn spoke** — core teach + checkpoint loop against saved markdown files.
3. **Test spoke** — dress rehearsal with generic format.
4. **Brain save** — folder structure + progress tracking.
5. **Everything else** — exam pattern learning, smart classification, cross-session knowledge bridging — layers on after v1 works.

### v1 Scope (Build This First)
- Simple hub that reads Brain folder and shows active goals
- Ingest spoke: PDF/PPTX → Markdown conversion with basic reorganization
- Learn spoke: unit-by-unit explanation with micro/macro checkpoint questions
- Test spoke: generic comprehensive test, two-pass (dress rehearsal + remediation)
- Brain save: folder structure, progress.md, session snapshots
- Goal-bound sessions with clean resume

### Post-v1 Backlog
- Adaptive hybrid classification (learns your patterns)
- Intelligent multi-file synthesis with contradiction flagging
- Smart extraction (glossary, TOC, grouped tables)
- Layered visual handling
- Progress-aware roadmap (flags previously studied concepts)
- Contextual explanations bridged to Brain history
- Adaptive mistake diagnosis
- Exam pattern learning from real papers
- Study time tracking per concept
- Auto-generated flashcards
- Confidence scoring
- Collaborative study mode
- Subject-adapted teaching pedagogy
- Smart hub advisor recommendations

## Session Summary

**Session:** Brainstorming session for designing a Claude Code study skill system
**Duration:** ~60 minutes across 3 techniques
**Techniques Used:** Morphological Analysis, What If Scenarios, Reverse Brainstorming
**Total Ideas Generated:** 27 design decisions + 6 future features + 3 design principles
**Themes Identified:** 5 (Ingestion, Learning, Assessment, Brain, Architecture)

**Design Principles Established:**
1. Working First, Smart Later
2. Event-Driven Studying
3. If It Feels Like Overhead, Simplify It

**Critical Technical Decision:** Two-phase architecture — Ingest and Learn run as separate spoke sessions to avoid context limits with large file sets.

**Next Step:** Begin building v1, starting with the hub and ingest spoke.
