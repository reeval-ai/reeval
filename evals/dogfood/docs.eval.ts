import { defineEval } from 'reeval'
import { docs } from './environments.ts'
import { graders, PROMPT, questions, setUp } from './setup.ts'

export default defineEval({
  environment: docs,
  graders,
  questions,
  // The agent can't reach the docs site, so the prompt says where its pages are.
  task: (c) => setUp(c, `${PROMPT} reeval's docs are in reeval-docs/.`),
})
