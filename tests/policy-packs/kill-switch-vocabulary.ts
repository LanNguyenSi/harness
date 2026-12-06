// Shared by every guard that keeps a gate-disable recipe out of text an
// agent may read (see init-no-agent-facing-pause-hint and the
// branch-protection instructions guard).
export const KILL_SWITCH_WORD = /\b(pause|resume)\b|\bgate\s+(?:disable|enable)\b/i;
