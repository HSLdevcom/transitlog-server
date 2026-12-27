import * as express from 'express'
import {
  IAccessToken,
  logoutFromIdentityProvider,
  requestAccessToken,
  requestUserInfo,
} from './authService'
import { ALLOW_DEV_LOGIN, REDIRECT_URI } from '../constants'
import { get } from 'lodash'
import { assignUserToGroups } from './groupAssignments'
import { getUserFromReq } from './requireUser'
import { addSeconds } from 'date-fns'

interface IAuthRequest {
  code: string
  redirect_uri?: string
}

interface IAuthResponse {
  isOk: boolean
  expiresAt?: number
  email?: string
  groups?: string[]
}

const authorize = async (req: express.Request, res: express.Response) => {
  const authRequest = req.body as IAuthRequest
  const { code, redirect_uri = REDIRECT_URI } = authRequest

  if (!code || typeof code !== 'string') {
    console.log('No authorization code')
    res.sendStatus(401)
    return
  }

  if (ALLOW_DEV_LOGIN === 'true' && code === 'dev') {
    return devLogin(req, res)
  }

  const tokenResponse: IAccessToken = await requestAccessToken(code, redirect_uri)
  const accessToken = get(tokenResponse, 'access_token', '')
  const verifiedUser = accessToken ? await requestUserInfo(accessToken) : null

  // Do not save anything to the session before the user has been verified
  if (!req.session || !verifiedUser) {
    console.log('Login failed: no verified user for the authorization code.')
    const response: IAuthResponse = {
      isOk: false,
    }
    res.status(401).send(response)
    return
  }

  const userInfo = await assignUserToGroups(verifiedUser)
  const expiresIn = get(tokenResponse, 'expires_in', 0)
  const expiresAt = addSeconds(new Date().getTime() / 1000, expiresIn).getTime() / 1000

  req.session.accessToken = accessToken
  req.session.expiresAt = expiresAt
  req.session.refreshToken = get(tokenResponse, 'refresh_token')
  req.session.email = userInfo.email
  req.session.groups = userInfo.groups
  req.session.userId = userInfo.userId
  // Left in sessions of the removed test login
  delete req.session._test

  const response: IAuthResponse = {
    isOk: true,
    expiresAt,
    email: userInfo.email,
  }
  res.status(200).json(response)
}

const devLogin = (req: express.Request, res: express.Response) => {
  if (process.env.ALLOW_DEV_LOGIN !== 'true') {
    console.log('Dev login not allowed.')

    const response: IAuthResponse = {
      isOk: false,
    }

    res.status(401).send(response)
  } else if (req.session) {
    req.session.accessToken = 'dev'
    req.session.email = 'dev@hsl.fi'
    req.session.groups = ['Admin', 'HSL'] // ['operator', 'op_22', 'nobina']

    const response: IAuthResponse = {
      isOk: true,
      email: req.session.email,
    }
    res.status(200).json(response)
  } else {
    const response: IAuthResponse = {
      isOk: false,
    }
    res.status(400).json(response)
  }
}

const checkExistingSession = async (req: express.Request, res: express.Response) => {
  const user = getUserFromReq(req)

  if (user) {
    const response: IAuthResponse = {
      isOk: true,
      email: user.email,
    }
    res.status(200).json(response)
    return
  }

  const response: IAuthResponse = {
    isOk: false,
  }

  res.status(200).send(response)
}

const logout = async (req: express.Request, res: express.Response) => {
  if (req.session && req.session.accessToken) {
    if (req.session.accessToken !== 'dev') {
      await logoutFromIdentityProvider(req.session.accessToken)
    }

    req.session.destroy(() => {
      res.sendStatus(200)
    })
  } else {
    res.sendStatus(401)
  }
}

export default {
  authorize,
  checkExistingSession,
  logout,
}
