// The names docs/TOOL-CONTRACT.md fixes (onetake-cli 1.0), in one place for the shell and
// the tests. Change them with the contract.

/** A staging folder's name. onetake-cli itself makes none (it reserves `.partial.wav` names and `recover` repairs them); the job records and their reconcile keep this pattern so the stand-in tool can prove the host-kill path. Nothing else is ever removed. */
export const STAGING_NAME: RegExp = /^\.onetake-[0-9a-f]{32}\.tmp$/;
export const SCHEMA_EVENTS: string = 'onetake-events';
export const SCHEMA_CAPABILITIES: string = 'onetake-capabilities';
export const SCHEMA_CONFIG: string = 'onetake-config';
export const SCHEMA_INPUTS: string = 'onetake-inputs';
export const SCHEMA_RECOVERY: string = 'onetake-recovery';
export const MAJOR: number = 1;
