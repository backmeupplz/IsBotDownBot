import { Api, TelegramClient, helpers, utils } from 'telegram'
import { FloodWaitError } from 'telegram/errors'
import { NewMessage, NewMessageEvent } from 'telegram/events'
import { StringSession } from 'telegram/sessions'
import { verifyBotIsAlive } from '@/helpers/checkBot'
import input from 'input'

const storeSession = new StringSession(process.env.SESSION)

// Only the peer id is used: loading the sender costs a request per reply, and the flood waits
// on those requests delayed replies past the check timeout
function eventHandler({ message }: NewMessageEvent) {
  if (message.peerId instanceof Api.PeerUser) {
    verifyBotIsAlive(Number(message.peerId.userId))
  }
}

let client: TelegramClient
export async function startTelegramClient() {
  client = new TelegramClient(
    storeSession,
    +process.env.TELEGRAM_API_ID,
    process.env.TELEGRAM_API_HASH,
    // Retries connecting forever: once out of retries, it stays disconnected until a restart
    {}
  )
  await client.start({
    phoneNumber: async () => await input.text('Phone ?'),
    password: async () => await input.text('Password ?'),
    phoneCode: async () => await input.text('Code ?'),
    onError: (err) => console.log(err),
  })
  client.addEventHandler(eventHandler, new NewMessage({ incoming: true }))
  // Only a first interactive login needs the new session string (to put into SESSION); never log an existing one
  if (!process.env.SESSION) console.log(client.session.save())
}

// Destroy, not disconnect: a disconnected client reconnects on its next ping. Two containers
// connected with the same session at once risk AUTH_KEY_DUPLICATED
export function stopTelegramClient() {
  return client?.destroy()
}

// Access hashes by user id: Telegram accepts messages to a user only with one, and SESSION does
// not store them, so every process has to collect them again
const peers = new Map<number, Api.TypeInputPeer>()

function rememberPeer(entity: unknown) {
  if (entity instanceof Api.User && entity.accessHash && !entity.min) {
    peers.set(Number(entity.id), utils.getInputPeer(entity))
  }
}

export function hasPeer(id: number) {
  return peers.has(id)
}

// GramJS never settles a request whose response it can't decode, and one such request would block
// the checker for good
const requestTimeout = 2 * 60
async function withTimeout<T>(request: Promise<T>) {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(
      () => rej(new Error('Telegram request timed out')),
      requestTimeout * 1000
    )
  })
  try {
    return await Promise.race([request, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// Every bot ever checked has a dialog with the account, so this restores the hashes of all of them
// with one request per 100 bots instead of a flood-limited contacts.resolveUsername for each.
// Not client.getDialogs: it fails on one dialog without a message and loses everything loaded.
// The next page is kept here, so a load cut short by an error goes on from the same place
// The main list and the archive are loaded apart: a request without a folder can miss dialogs
const folders = [0, 1].map((folderId) => ({
  folderId,
  loaded: false,
  total: 0,
  seen: new Set<string>(),
  nextPage: {
    offsetDate: 0,
    offsetId: 0,
    offsetPeer: new Api.InputPeerEmpty() as Api.TypeInputPeer,
  },
}))
export async function loadPeersFromDialogs() {
  for (const folder of folders) {
    while (!folder.loaded) {
      await loadDialogsPage(folder)
    }
  }
}

async function loadDialogsPage(folder: (typeof folders)[number]) {
  const { folderId, seen, nextPage } = folder
  const page = await withTimeout(
    client.invoke(
      new Api.messages.GetDialogs({
        ...nextPage,
        folderId,
        excludePinned: !!nextPage.offsetId,
        limit: 100,
        hash: helpers.returnBigInt(0),
      })
    )
  )
  let next: ReturnType<typeof readDialogsPage>
  if ('dialogs' in page) {
    next = readDialogsPage(page)
    page.dialogs.forEach(({ peer }) => seen.add(utils.getPeerId(peer)))
    folder.total ||= 'count' in page ? page.count : page.dialogs.length
  }
  folder.loaded =
    !next ||
    !(page instanceof Api.messages.DialogsSlice) ||
    // Dates only go down: anything else would load the same pages again and again
    (nextPage.offsetDate && next.offsetDate > nextPage.offsetDate) ||
    (next.offsetId === nextPage.offsetId &&
      next.offsetDate === nextPage.offsetDate)
  if (folder.loaded) {
    console.log(
      `Read ${seen.size} of ${folder.total} dialogs in folder ${folderId}, ${peers.size} access hashes so far`
    )
  } else {
    folder.nextPage = next
  }
}

// Remembers the users of the page and returns the offset of the next one: the last dialog that has
// both a message and a usable peer
function readDialogsPage(
  page: Api.messages.Dialogs | Api.messages.DialogsSlice
) {
  page.users.forEach(rememberPeer)
  const entities = new Map(
    [...page.users, ...page.chats]
      .filter(
        (entity) =>
          !(entity instanceof Api.UserEmpty || entity instanceof Api.ChatEmpty)
      )
      .map((entity) => [utils.getPeerId(entity), entity])
  )
  for (const dialog of [...page.dialogs].reverse()) {
    if (!(dialog instanceof Api.Dialog)) {
      continue
    }
    const peerId = utils.getPeerId(dialog.peer)
    const message = page.messages.find(
      (message) =>
        message.id === dialog.topMessage &&
        message.peerId &&
        utils.getPeerId(message.peerId) === peerId
    )
    // MessageEmpty has the field too, but no value in it
    if (!message || !('date' in message) || !message.date) {
      continue
    }
    try {
      return {
        offsetDate: message.date,
        offsetId: message.id,
        offsetPeer: utils.getInputPeer(entities.get(peerId)),
      }
    } catch {
      // No access hash: use the dialog before it
    }
  }
}

let floodedUntil = 0
export function secondsOfFloodWaitLeft() {
  return Math.max(0, (floodedUntil - Date.now()) / 1000)
}

export async function sendStartToBot(id: number) {
  if (!client.connected) {
    throw new Error('client not connected')
  }
  const peer = peers.get(id)
  if (!peer) {
    throw new Error(`no access hash for ${id}`)
  }
  try {
    await withTimeout(client.sendMessage(peer, { message: '/start' }))
  } catch (error) {
    if (error instanceof FloodWaitError) {
      floodedUntil = Date.now() + error.seconds * 1000
    }
    throw error
  }
}

// People asking about new bots share this limit with the checker, so after hitting it the checker
// leaves usernames alone for a day
let resolvingPausedUntil = 0
export function isResolvingPaused() {
  return !client.connected || Date.now() < resolvingPausedUntil
}

export async function getEntityByUsername(username: string) {
  if (!client.connected) {
    throw new Error('client not connected')
  }
  try {
    const entity = await withTimeout(client.getEntity(username))
    rememberPeer(entity)
    return entity
  } catch (error) {
    if (error instanceof FloodWaitError) {
      // Only the first one starts a day, or people's requests would extend the pause forever
      const seconds = isResolvingPaused()
        ? error.seconds
        : Math.max(error.seconds, 24 * 60 * 60)
      resolvingPausedUntil = Math.max(
        resolvingPausedUntil,
        Date.now() + seconds * 1000
      )
    }
    throw error
  }
}
