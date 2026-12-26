import * as z from 'zod'
import { manifest } from '../manifest'
import { addItemSchema, addUnitSchema, changeItemSchema, changeUnitSchema, confirmReadSchema, removeItemSchema, removeUnitSchema, addFileSchema, removeFileSchema, spaceSchema, switchesSchema, addTrainingSchema, assignPeopleSchema, assignSchema, cancelEnrolmentsSchema, changeTrainingSchema, closeTrainingSchema, finishTrainingSchema, recordTrainingSchema, extensionSchema, handInSchema, postSchema, returnSchema, ticksSchema, updatePostSchema, withdrawSchema } from './schemas'

const base = manifest.apiBasePath
const err = z.object({ error: z.string(), message: z.string() })
const json = (schema: z.ZodType) => ({ 'application/json': { schema } })
const ok = {
  '200': { description: 'OK' },
  '403': { description: 'Forbidden, or the module is not enabled', content: json(err) },
  '404': { description: 'No such class or post for this reader', content: json(err) },
  '409': { description: 'Refused', content: json(err) },
}
const post = (summary: string, schema: z.ZodType, description?: string) => ({
  post: { summary, ...(description ? { description } : {}), tags: ['learning'], requestBody: { content: json(schema) }, responses: ok },
})
const get = (summary: string, required: string[] = [], optional: string[] = []) => ({
  get: {
    summary,
    tags: ['learning'],
    parameters: [
      ...required.map((name) => ({ name, in: 'query', required: true, schema: { type: 'string' } })),
      ...optional.map((name) => ({ name, in: 'query', required: false, schema: { type: 'string' } })),
    ],
    responses: ok,
  },
})

export const paths = {
  [`${base}/classes`]: get('Classes this person may post to'),
  [`${base}/posts`]: {
    ...get("A class's homework and diary, with tick counts", ['target']),
    ...post('Post homework or a diary entry', postSchema, 'The class, and the guardians where the parent portal is on, are told of homework at most once in eight hours.'),
  },
  [`${base}/posts/update`]: post('Correct a post', updatePostSchema, 'The whole post is sent. The due time can only move later, and the class is told of each such change.'),
  [`${base}/posts/withdraw`]: post('Withdraw a post, with a reason', withdrawSchema),
  [`${base}/ticks`]: post('Save who did the homework', ticksSchema, 'A tick changed by somebody else since the page was loaded refuses the whole save.'),
  [`${base}/submissions`]: post('Hand in written work, or replace it until it is returned', handInSchema, 'Students only. Late is marked by the server from the due time, or the student\u2019s own extension.'),
  [`${base}/submissions/return`]: post('Return work, with or without feedback', returnSchema, 'Sends the hand-in time the page showed, so a replaced text is not returned unread.'),
  [`${base}/extensions`]: post('Give one student more time', extensionSchema),
  [`${base}/submission`]: get('One hand-in: the class staff, the student, or their guardian', ['submissionId']),
  [`${base}/me`]: get("The signed-in student's homework and diary"),
  [`${base}/post`]: get('One post, as this reader may see it', ['postId'], ['studentId']),
  [`${base}/link`]: {
    get: {
      summary: "Open the post's link",
      tags: ['learning'],
      parameters: [{ name: 'postId', in: 'query', required: true, schema: { type: 'string' } }],
      responses: { '303': { description: 'To the stored address' }, '404': { description: 'No such post for this reader', content: json(err) } },
    },
  },
  [`${base}/files`]: post('Add one file to homework or a diary entry', addFileSchema, 'PDF, PNG, JPEG, Word, Excel or PowerPoint, at most 10 MB.'),
  [`${base}/files/remove`]: post('Remove a file', removeFileSchema),
  [`${base}/file`]: {
    get: {
      summary: 'Download a file',
      tags: ['learning'],
      parameters: [{ name: 'fileId', in: 'query', required: true, schema: { type: 'string' } }],
      responses: { '200': { description: 'The file, always as a download' }, '404': { description: 'No such file for this reader', content: json(err) }, '410': { description: 'Removed or withdrawn', content: json(err) } },
    },
  },
  [`${base}/material/classes`]: get('Classes whose material this person can open', [], ['studentId']),
  [`${base}/material`]: get('The material of a class, by unit', ['target'], ['studentId']),
  [`${base}/material/item`]: get('One page or link', ['itemId'], ['studentId']),
  [`${base}/material/link`]: {
    get: {
      summary: 'Open a link',
      tags: ['learning'],
      parameters: [{ name: 'itemId', in: 'query', required: true, schema: { type: 'string' } }, { name: 'studentId', in: 'query', required: false, schema: { type: 'string' } }],
      responses: { '303': { description: 'To the stored address, without a referrer' }, '404': { description: 'No such material for this reader', content: json(err) } },
    },
  },
  [`${base}/units`]: post('Add a unit to a class', addUnitSchema),
  [`${base}/units/update`]: post('Rename or move a unit', changeUnitSchema),
  [`${base}/units/remove`]: post('Remove a unit and what is in it', removeUnitSchema),
  [`${base}/items`]: post('Add a page or a link to a unit', addItemSchema),
  [`${base}/items/update`]: post('Change a page or link', changeItemSchema, 'Sends the version the page showed. A change of title, text or address is a new version.'),
  [`${base}/items/remove`]: post('Remove a page or link', removeItemSchema),
  [`${base}/reads`]: post('Confirm having read a page or link', confirmReadSchema, 'Students only, for the version they saw.'),
  [`${base}/settings`]: { ...get('The file space and switch'), ...post('Switch teachers\u2019 files on or off', switchesSchema) },
  [`${base}/settings/space`]: post('Give file space; the operator of the server only', spaceSchema),
  [`${base}/training`]: get("The signed-in person's training"),
  [`${base}/training/finish`]: post('Say you have finished, on the version of the text you saw', finishTrainingSchema),
  [`${base}/training/one`]: get('One training: whoever has an entry in it, or an administrator', ['trainingId']),
  [`${base}/training/link`]: {
    get: {
      summary: "Open the training's link",
      tags: ['learning'],
      parameters: [{ name: 'trainingId', in: 'query', required: true, schema: { type: 'string' } }],
      responses: { '303': { description: 'To the stored address' }, '404': { description: 'No such training for this reader', content: json(err) } },
    },
  },
  [`${base}/training/groups`]: get('Everybody, each department and each designation, with numbers'),
  [`${base}/training/list`]: get('Every training and how far it is'),
  [`${base}/training/register`]: get('Who must do a training, by when, and who did it', ['trainingId'], ['state', 'after', 'q', 'n']),
  [`${base}/training/add`]: post('Add a training', addTrainingSchema),
  [`${base}/training/change`]: post('Change a training', changeTrainingSchema, 'The version rises with title, text or link; nobody is reopened.'),
  [`${base}/training/close`]: post('Close a training, with a reason', closeTrainingSchema, 'Open entries are cancelled. Finished ones stay.'),
  [`${base}/training/assign`]: post('Assign a group, or with group "new" add who joined the stored groups', assignSchema),
  [`${base}/training/assign-people`]: post('Assign single people', assignPeopleSchema),
  [`${base}/training/record`]: post('Record who did it', recordTrainingSchema, 'One row that is not open refuses the whole save.'),
  [`${base}/training/cancel`]: post('Cancel entries, with a reason', cancelEnrolmentsSchema),
}
