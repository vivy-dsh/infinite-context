# Source and changes

This MIT-licensed distribution extracts DIVA's context compaction code. The original copyright notices are in [LICENSE](LICENSE).

- The checkpoint, budget, session, evidence and scope code derives from vivy-dsh/memtle-dsh at `b05f79d` (`dsh-actmem-recap/src`, `memory/src/work-view.mjs` and selected `_shared` helpers).
- The leading system-message handling in `src/window.mjs` incorporates the correction from dsh-actmem-recap at `138cb62`.
- The tests adapt the work-context suites from diva-dsh at `137ce8e`.

Relative imports have been localized. Host memory tools are optional and the plugin checks local session scope before compaction. The plain-text API, example and isolated package tests are specific to this distribution. DeepSeek Harness packages are installed separately for integration tests.
