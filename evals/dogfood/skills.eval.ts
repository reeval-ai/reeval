import { defineEval } from 'reeval'
import { skills } from './environments.ts'
import { graders, PROMPT, questions, setUp } from './setup.ts'

export default defineEval({
  environment: skills,
  graders,
  questions,
  task: (c) => setUp(c, PROMPT),
})
