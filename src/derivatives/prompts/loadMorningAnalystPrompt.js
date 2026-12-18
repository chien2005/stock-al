/**
 * Loader for VN30F Morning Analyst V2.0 Master Prompt (synced from .agents/agents/vn30f-morning-analyst-v2.md)
 */
const fs = require('fs');
const path = require('path');

const AGENT_PROMPT_PATHS = [
  path.join(__dirname, '..', '..', '..', '.agents', 'agents', 'vn30f-morning-analyst-v2.md'),
  path.join(__dirname, 'vn30fMorningAnalystV2.md'),
];

function loadMorningAnalystMasterPrompt() {
  for (const p of AGENT_PROMPT_PATHS) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        // Strip YAML frontmatter if present
        return raw.replace(/^---[\s\S]*?---\s*/, '').trim();
      }
    } catch (_) {
      // try next path
    }
  }
  throw new Error('Missing vn30f-morning-analyst-v2.md agent prompt file');
}

module.exports = {
  AGENT_PROMPT_PATHS,
  loadMorningAnalystMasterPrompt,
};
