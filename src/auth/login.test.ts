import express from 'express'
import session from 'express-session'
import { AddressInfo } from 'net'
import { Server } from 'http'
import nodeFetch from 'node-fetch'

const mockConstants = {
  LOGIN_PROVIDER_URI: 'https://login.example',
  // Used only by the removed test login
  TESTING_LOGIN_PROVIDER_URI: 'https://test-login.example',
  REDIRECT_URI: 'https://ui.example',
  ALLOW_DEV_LOGIN: 'false',
}

jest.mock('../constants', () => mockConstants)
jest.mock('node-fetch', () => ({ __esModule: true, default: jest.fn() }))
jest.mock('./groupAssignments', () => ({ assignUserToGroups: jest.fn(async (user) => user) }))

import authEndpoints from './authEndpoints'
import { assignUserToGroups } from './groupAssignments'
import { getUserFromReq, requireUser } from './requireUser'

const providerFetch = nodeFetch as unknown as jest.Mock
const GROUPS_CLAIM = 'https://oneportal.trivore.com/claims/groups'

let server: Server
let url = ''
let cookie = ''

const reply = (status: number, body: object) => ({
  ok: status < 400,
  status,
  json: async () => body,
})

// The fake login provider: knows one code and one token
const provider = async (address: string, options: any = {}) => {
  if (address.startsWith('https://login.example/openid/token')) {
    return address.includes('code=valid-code')
      ? reply(200, { access_token: 'valid-token', expires_in: 3600, refresh_token: 'refresh' })
      : reply(400, { error: 'invalid_grant' })
  }
  if (address === 'https://login.example/openid/userinfo') {
    return options.headers.Authorization === 'Bearer valid-token'
      ? reply(200, { sub: 'user-1', email: 'user@example.com', [GROUPS_CLAIM]: ['op_1'] })
      : reply(401, { error: 'invalid_token' })
  }
  if (address.startsWith('https://test-login.example')) {
    return reply(200, {
      sub: 'x',
      email: 'someone@hsl.fi',
      [GROUPS_CLAIM]: ['HSL', 'HSL-admin'],
    })
  }
  throw new Error(`Unexpected request to ${address}`)
}

const call = async (path: string, body?: object) => {
  const response = await fetch(url + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', cookie },
    body: body && JSON.stringify(body),
  })
  cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie
  return { status: response.status, body: (await response.json()) as any }
}

beforeAll((done) => {
  const app = express()
  app.use(express.json())
  app.use(session({ secret: 'test', resave: false, saveUninitialized: true }))
  app.post('/login', (req, res) => void authEndpoints.authorize(req, res))
  app.get('/session', (req, res) => void authEndpoints.checkExistingSession(req, res))
  app.get('/user', (req, res) => void res.json({ user: getUserFromReq(req) }))
  // Puts an old session in the store
  app.post('/old-session', (req, res) => {
    Object.assign(req.session, req.body)
    res.json({})
  })
  server = app.listen(0, () => {
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    done()
  })
})

afterAll((done) => void server.close(done))

beforeEach(() => {
  cookie = ''
  mockConstants.ALLOW_DEV_LOGIN = 'false'
  delete process.env.ALLOW_DEV_LOGIN
  providerFetch.mockReset().mockImplementation(provider)
  ;(assignUserToGroups as jest.Mock).mockClear()
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})

const expectLoggedOut = async () => {
  expect((await call('/session')).body).toEqual({ isOk: false })
  expect((await call('/user')).body).toEqual({ user: null })
}

describe('login', () => {
  test('a valid code logs the user in with the groups from the login provider', async () => {
    const response = await call('/login', { code: 'valid-code', isTest: false })

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ isOk: true, email: 'user@example.com' })
    expect((await call('/session')).body).toEqual({ isOk: true, email: 'user@example.com' })
    expect((await call('/user')).body.user).toEqual({
      email: 'user@example.com',
      groups: ['op_1'],
      accessToken: 'valid-token',
    })
  })

  test.each([true, 'true', 1])(
    'isTest=%p does not change how the code is checked',
    async (isTest) => {
      const response = await call('/login', { code: 'any-token', isTest })

      expect(response.status).toBe(401)
      expect(response.body).toEqual({ isOk: false })
      const addresses = providerFetch.mock.calls.map(([address]) => address)
      expect(
        addresses.filter((address) => !address.startsWith('https://login.example/'))
      ).toEqual([])
      expect(assignUserToGroups).not.toHaveBeenCalled()
      await expectLoggedOut()
    }
  )

  test('an invalid code is refused', async () => {
    expect((await call('/login', { code: 'wrong' })).status).toBe(401)
    await expectLoggedOut()
  })

  test.each([
    ['an error', async () => reply(401, { error: 'invalid_token' })],
    [
      'an error with user data',
      async () => reply(500, { sub: 'user-1', email: 'a@example.com' }),
    ],
    ['no email', async () => reply(200, { sub: 'user-1' })],
    ['no user ID', async () => reply(200, { email: 'a@example.com' })],
    ['no answer', async () => Promise.reject(new Error('timeout'))],
  ])('no session is saved when the user info request gives %s', async (_, userInfo) => {
    providerFetch.mockImplementation((address: string) =>
      address.endsWith('/userinfo') ? userInfo() : provider(address)
    )

    expect((await call('/login', { code: 'valid-code' })).status).toBe(401)
    await expectLoggedOut()
  })

  test('a failed login keeps the existing session', async () => {
    await call('/login', { code: 'valid-code' })
    expect((await call('/login', { code: 'wrong' })).status).toBe(401)
    expect((await call('/session')).body).toEqual({ isOk: true, email: 'user@example.com' })
  })

  test('tokens are not written to the log', async () => {
    providerFetch.mockImplementation((address: string) =>
      address.endsWith('/userinfo') ? reply(200, { sub: 'user-1' }) : provider(address)
    )
    await call('/login', { code: 'valid-code' })
    expect(JSON.stringify((console.log as jest.Mock).mock.calls)).not.toContain('valid-token')
  })

  test.each([[undefined], [''], [{ a: 1 }], [['dev']]])('code %p is refused', async (code) => {
    const response = await fetch(url + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    expect(response.status).toBe(401)
    expect(providerFetch).not.toHaveBeenCalled()
  })
})

describe('dev login', () => {
  test('is refused when it is not allowed', async () => {
    expect((await call('/login', { code: 'dev' })).status).toBe(401)
    await expectLoggedOut()
  })

  test('works when it is allowed', async () => {
    mockConstants.ALLOW_DEV_LOGIN = process.env.ALLOW_DEV_LOGIN = 'true'
    expect((await call('/login', { code: 'dev' })).status).toBe(200)
    expect((await call('/session')).body).toEqual({ isOk: true, email: 'dev@hsl.fi' })
  })
})

describe('sessions from earlier versions', () => {
  test.each([
    ['test login', { accessToken: 'x', email: 'testing@hsl.fi', _test: true }],
    [
      'test login with groups',
      { accessToken: 'x', email: 'a@hsl.fi', groups: ['HSL'], _test: true },
    ],
    ['dev login', { accessToken: 'dev', email: 'dev@hsl.fi', groups: ['Admin', 'HSL'] }],
    ['login without a verified user', { accessToken: 'x' }],
  ])('%s is not valid', async (_, old) => {
    await call('/old-session', old)
    await expectLoggedOut()
  })

  test('a normal session stays valid', async () => {
    const old = { accessToken: 'x', email: 'a@example.com', groups: ['HSL'], _test: false }
    await call('/old-session', old)
    const { user } = (await call('/user')).body
    expect(requireUser(user, 'HSL')).toBe(true)
  })

  test('a user with an old test session can log in normally', async () => {
    await call('/old-session', { accessToken: 'x', email: 'testing@hsl.fi', _test: true })
    expect((await call('/login', { code: 'valid-code' })).status).toBe(200)
    expect((await call('/session')).body).toEqual({ isOk: true, email: 'user@example.com' })
  })
})
