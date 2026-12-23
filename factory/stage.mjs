#!/usr/bin/env node
// One stage of the factory as a level 1 neuron (agent-neuron SPEC 3.2):
// `node stage.mjs <stage>`. It speaks the protocol and nothing else; what the
// stage decides is stages.mjs's. A stage answers { payload, to }: `to` names
// the stage it hands the task to, and must be one of its links.
import { serve } from './serve.mjs';
import { decide } from './stages.mjs';

const stage = process.argv[2];
serve((payload, inputs) => decide(stage, payload, inputs));
