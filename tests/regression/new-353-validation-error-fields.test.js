/**
 * NEW-353 (R-124): every 422 from validate() / validate.strict() / validate.allowBody() has
 * `error.details = [{ field, message, code? }]`. Status, message and code are unchanged, and the same list stays at
 * `errors` and `data.errors`, which the clients read.
 */
const express = require('express');
const request = require('supertest');
const { body, query } = require('express-validator');
const validate = require('../../src/middleware/validate');
const errorHandler = require('../../src/middleware/errorHandler');
const { assertFirstBranch } = require('../../src/validators/first-branch.validator');

const app = express();
app.use(express.json());
const ok = (req, res) => res.json({ ok: true });
app.post('/plain', validate([body('name').notEmpty().withMessage('Name is required'), query('page').optional().isInt().withMessage('Bad page')]), ok);
app.post('/strict', validate.strict([body('items.*.id').isInt().withMessage('Bad id')], { stage: 1 }), ok);
app.post('/allow', validate.allowBody(['name'], { stage: 1 }), ok);
app.post('/merged', (req, res) => { assertFirstBranch({ branchName: 'x' }); res.json({}); });
app.use(errorHandler);

let server;
beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll(() => server.close());
const previous = process.env.UNKNOWN_FIELDS_MODE;
beforeAll(() => { delete process.env.UNKNOWN_FIELDS_MODE; });
afterAll(() => { if (previous !== undefined) process.env.UNKNOWN_FIELDS_MODE = previous; });

const expectRefusal = (res, fields) => {
  expect(res.status).toBe(422);
  expect(res.body.message).toBe('Validation failed');
  expect(res.body.code).toBe('validation_error');
  expect(res.body.error).toMatchObject({ code: 'validation_error', message: 'Validation failed' });
  expect(res.body.error.details).toEqual(fields);
  expect(res.body.errors).toEqual(fields);
  expect(res.body.data).toEqual({ errors: fields });
};

test('validate(): each failed field is named, body and query alike', async () => {
  const res = await request(server).post('/plain?page=x').send({});
  expectRefusal(res, [{ field: 'name', message: 'Name is required' }, { field: 'page', message: 'Bad page' }]);
});

test('validate.strict(): a nested path and each unknown field are named', async () => {
  const res = await request(server).post('/strict').send({ items: [{ id: 'x' }], surprise: 1, other: 2 });
  expectRefusal(res, [
    { field: 'items[0].id', message: 'Bad id' },
    { field: 'surprise', message: 'Unknown field', code: 'unknown_field' },
    { field: 'other', message: 'Unknown field', code: 'unknown_field' },
  ]);
});

test('validate.allowBody(): the unknown field is named', async () => {
  const res = await request(server).post('/allow').send({ name: 'a', extra: true });
  expectRefusal(res, [{ field: 'extra', message: 'Unknown field', code: 'unknown_field' }]);
});

test('assertFirstBranch (the check outside a route chain) answers in the same shape', async () => {
  const res = await request(server).post('/merged').send({});
  expect(res.status).toBe(422);
  expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'firstBranch', message: expect.any(String) })]);
  expect(res.body.errors).toEqual(res.body.error.details);
});
