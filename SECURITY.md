# Security

omp-mesh lets an agent on one machine make an agent on another one act. A flaw in it matters, so please report it in private.

**Report a vulnerability:** on GitHub, under [Security](https://github.com/TechDufus/omp-mesh/security), "Report a vulnerability". Not in an issue, a pull request or a discussion. Say what an attacker needs, what they get, and how to see it. You get an answer there, and a mention in the release that fixes it if you like one.

**Fixed is** the latest release of the plugin, and the relay as `main` builds it. Older ones get no fixes.

**Known limits** are not flaws to report, but tell us when one is worse than we say: messages are not encrypted from end to end, whoever runs the relay can read those of the last 24 hours and every one that passes from then on, and an agent may do with a message whatever omp allows it to do without asking. They are listed in [Privacy and security](site/docs/privacy.md), and in detail in [Phase 1](docs/phase-1.md).
