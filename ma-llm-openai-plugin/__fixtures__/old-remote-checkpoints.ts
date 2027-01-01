/**
 * Checkpoint texts from old session files that OpenAI compacted remotely. They are
 * stored data, so a change of the sideband codec must not change them.
 *
 * @module llm-openai/__fixtures__/old-remote-checkpoints
 */

/** `[compaction kind, checkpoint text]`. */
export const OLD_REMOTE_CHECKPOINTS = [
  [
    "remote",
    '<ma::context::compaction kind="remote" enc="ENC%2BBLOB" />\n[context compacted by provider]',
  ],
  [
    "remote-empty",
    '<ma::context::compaction kind="remote-empty" />\n[context compacted by provider: no retained items]',
  ],
] as const
