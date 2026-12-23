// Runs the compiled checker against a stubbed Telegram client: `bun run build-ts && bun run test`
process.env.TOKEN = 'test'
process.env.TELEGRAM_API_ID = '1'
process.env.TELEGRAM_API_HASH = 'test'
require('module-alias/register')
const assert = require('assert')
const { mock, test } = require('node:test')
const bigInt = require('big-integer')

mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })

const { Api, TelegramClient } = require('telegram')
const { _dispatchUpdate } = require('telegram/client/updates')
const { FloodWaitError } = require('telegram/errors')

const day = 24 * 60 * 60 * 1000
const user = (id) =>
  new Api.User({ id: bigInt(id), accessHash: bigInt(id * 10), bot: true })
// Goes through the dispatcher and the event filter of GramJS, like a real update
const deliver = (id, out = false) =>
  _dispatchUpdate(client, {
    update: new Api.UpdateShortMessage({
      id: 1,
      date: 1,
      out,
      userId: bigInt(id),
      message: 'hi',
    }),
  })

// The last two dialogs of the first page have an empty message and none at all, and the second page
// fails once
const failures = [new FloodWaitError({ capture: 300 })]
const peer = (id) => new Api.PeerUser({ userId: bigInt(id) })
const page = (...dialogs) =>
  new Api.messages.DialogsSlice({
    count: 4,
    dialogs: dialogs.map(
      ({ id, topMessage }) => new Api.Dialog({ peer: peer(id), topMessage })
    ),
    messages: dialogs
      .filter(({ topMessage }) => topMessage)
      .map(({ id, topMessage }) =>
        topMessage === 8
          ? new Api.MessageEmpty({ id: topMessage, peerId: peer(id) })
          : new Api.Message({
              id: topMessage,
              date: topMessage * 10,
              peerId: peer(id),
              message: '/start',
            })
      ),
    chats: [],
    users: dialogs.map(({ id }) => user(id)),
  })
const requestedOffsets = []
const dialogs = ({ folderId, offsetId, offsetDate, offsetPeer }) => {
  if (folderId === 1) return page({ id: 104, topMessage: 0 })
  requestedOffsets.push(offsetId)
  if (!offsetId)
    return page(
      { id: 100, topMessage: 9 },
      { id: 103, topMessage: 8 },
      { id: 102, topMessage: 0 }
    )
  if (failures.length) throw failures.pop()
  if (offsetId !== 9) return page()
  assert.strictEqual(offsetDate, 90)
  assert.ok(offsetPeer.userId.eq(100))
  return page({ id: 101, topMessage: 5 })
}

let client
let send = () => undefined
const sent = []
const resolved = []
Object.defineProperty(TelegramClient.prototype, 'connected', {
  get: () => true,
})
Object.assign(TelegramClient.prototype, {
  async start() {
    client = this
    client._selfInputPeer = { userId: 1 }
  },
  invoke: async (request) => dialogs(request),
  getEntity: async (username) => {
    if (username === 'flood') throw new FloodWaitError({ capture: 300 })
    resolved.push(username)
    return user(200)
  },
  sendMessage: async (peer) => {
    assert.ok(peer instanceof Api.InputPeerUser)
    assert.ok(peer.accessHash.eq(peer.userId.multiply(10)))
    sent.push(Number(peer.userId))
    return send(Number(peer.userId))
  },
})

const chats = require('../dist/models/Chat')
chats.findChatsSubscribedToBot = async () => [{ telegramId: 7, language: 'en' }]
const subscribers = new Map([['bot101', 2]])
chats.countSubscribers = async () => subscribers
const notified = []
require('../dist/helpers/sendout').default = async (_, key) =>
  notified.push(key)

let allBots = []
require('../dist/models/Bot').getBots = async () => [...allBots]
const delays = []
require('../dist/helpers/delay').default = async (s) => delays.push(s)

const telegram = require('../dist/helpers/telegramClient')
const { checkBotAndDoSendout } = require('../dist/helpers/checkBot')
const { check, pickBotsToCheck } = require('../dist/helpers/checker')

const bot = (telegramId, fields) => ({
  username: `bot${telegramId}`,
  telegramId,
  isDown: false,
  lastChecked: new Date(),
  save: async () => undefined,
  ...fields,
})
const flush = () => new Promise((resolve) => setTimeout(resolve, 20))
const ago = (days) => new Date(Date.now() - days * day)

test('checks work after a restart', async (t) => {
  await telegram.startTelegramClient()

  await t.test('a pass takes access hashes from dialogs', async () => {
    send = (id) => deliver(id)
    const back = [100, 102, 101].map((id) =>
      bot(id, { isDown: true, downSince: ago(0.1) })
    )
    allBots = back.slice(0, 2)
    await check()
    assert.deepStrictEqual(sent.splice(0), [100, 102])
    allBots = back
    await check()
    assert.deepStrictEqual(sent, [101, 100, 102]) // Most subscribers first
    assert.deepStrictEqual(requestedOffsets, [0, 9, 9, 5])
    assert.ok(back.every(({ isDown }) => !isDown))
    assert.deepStrictEqual(notified.splice(0), ['up', 'up', 'up'])
    assert.deepStrictEqual(resolved, [])
    assert.ok(telegram.hasPeer(104)) // Archived
  })

  await t.test('coming back after a gap in checks is silent', async () => {
    const back = bot(100, {
      isDown: true,
      downSince: ago(200),
      lastChecked: ago(200),
    })
    await checkBotAndDoSendout(back)
    assert.strictEqual(back.isDown, false)
    assert.deepStrictEqual(notified, [])
  })

  await t.test('the answer timeout starts after the send', async () => {
    let finishSend
    send = (id) => {
      deliver(id, true) // The account's own /start is not an answer
      return new Promise((resolve) => (finishSend = resolve))
    }
    const dead = bot(101)
    const check = checkBotAndDoSendout(dead)
    await flush()
    mock.timers.tick(50 * 1000)
    await flush()
    assert.strictEqual(dead.isDown, false)
    finishSend()
    await flush()
    mock.timers.tick(20 * 1000)
    await check
    assert.strictEqual(dead.isDown, true)
    assert.deepStrictEqual(notified.splice(0), ['down'])
  })

  await t.test('a bot without a dialog is resolved once', async () => {
    send = (id) => deliver(id)
    await checkBotAndDoSendout(bot(200))
    await checkBotAndDoSendout(bot(200))
    assert.deepStrictEqual(resolved, ['bot200'])
  })

  await t.test(
    'a flood wait keeps the status and pauses the pass',
    async () => {
      send = () => {
        throw new FloodWaitError({ capture: 300 })
      }
      const flooded = bot(100)
      allBots = [flooded]
      delays.length = 0
      await check()
      assert.strictEqual(flooded.isDown, false)
      assert.deepStrictEqual(delays, [302])
    }
  )

  await t.test('rare bots are limited and tried once a day', async () => {
    const down = { isDown: true, downSince: ago(9), lastChecked: ago(9) }
    const bots = [
      bot(100),
      bot(101, down),
      ...[301, 302].map((id) => bot(id, down)),
    ]
    const pick = () => pickBotsToCheck(bots).map((b) => b.telegramId)
    assert.deepStrictEqual(pick(), [100, 101, 301])
    mock.timers.tick(day / 2)
    assert.deepStrictEqual(pick(), [100, 302])
    mock.timers.tick(day)
    assert.deepStrictEqual(pick(), [100, 101, 301]) // Tried the longest ago
    bots.push(bot(303, down))
    assert.deepStrictEqual(pick(), [100, 303]) // Never tried
  })

  await t.test('a flood wait pauses resolving for a day', async () => {
    const pick = () =>
      pickBotsToCheck([bot(401), bot(402)]).map((b) => b.telegramId)
    allBots = [bot(401, { username: 'flood' })]
    await check()
    assert.deepStrictEqual(pick(), [])
    mock.timers.tick(day / 2)
    // A person's request does not start the day again
    await assert.rejects(telegram.getEntityByUsername('flood'))
    mock.timers.tick(day / 2 + 1)
    assert.deepStrictEqual(pick(), [401]) // Kept its place
  })
})
