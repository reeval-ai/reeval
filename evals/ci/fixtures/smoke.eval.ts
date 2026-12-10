// TEMPORARY: delete with the CI action prototype.
import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'

export default defineEval({
  graders: [hasFile('hello.txt', /^hello\s*$/i)],
  task: async (c) => {
    await c.send('Create a file named hello.txt that contains the word hello.')
  },
})
