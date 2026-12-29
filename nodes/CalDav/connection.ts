import { NodeConnectionTypes } from 'n8n-workflow';

/** n8n before 1.84 does not export NodeConnectionTypes. */
export const MAIN = NodeConnectionTypes?.Main ?? 'main';
