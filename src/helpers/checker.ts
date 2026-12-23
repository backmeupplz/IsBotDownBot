import { Bot, getBots } from '@/models/Bot'
import { checkBotAndDoSendout, stopResolvingChecks } from '@/helpers/checkBot'
import { countSubscribers } from '@/models/Chat'
import {
  hasPeer,
  isResolvingPaused,
  loadPeersFromDialogs,
  secondsOfFloodWaitLeft,
} from '@/helpers/telegramClient'
import delay from '@/helpers/delay'

const initialCheckTimeout = 5
const checkingInterval = 10 * 60 // once every 10 minutes
const checkStep = 10
// Telegram limits both sending and resolving usernames, so one pass takes only a few of the bots
// that are down for over a day and of the bots without an access hash, each at most once a day
const longDownPerPass = 50
const unresolvedPerPass = 1
const day = 24 * 60 * 60 * 1000
const lastTried = new Map<number, number>()

export function pickBotsToCheck<
  T extends Pick<Bot, 'telegramId' | 'isDown' | 'downSince' | 'lastChecked'>
>(bots: T[]) {
  const dayAgo = Date.now() - day
  const isLongDown = (bot: T) => bot.isDown && !(+bot.downSince > dayAgo)
  const triedAt = (bot: T) => lastTried.get(bot.telegramId) || 0
  const wasTried = (bot: T) => triedAt(bot) > dayAgo
  const reachable = bots.filter((bot) => hasPeer(bot.telegramId))
  const rare = [
    ...reachable
      .filter(
        (bot) => isLongDown(bot) && +bot.lastChecked < dayAgo && !wasTried(bot)
      )
      .slice(0, longDownPerPass),
    ...bots
      .filter((bot) => !hasPeer(bot.telegramId) && !wasTried(bot))
      // Usernames that no longer exist must not hold up the bots never tried
      .sort((a, b) => triedAt(a) - triedAt(b))
      .slice(0, isResolvingPaused() ? 0 : unresolvedPerPass),
  ]
  rare.forEach((bot) => lastTried.set(bot.telegramId, Date.now()))
  return [...reachable.filter((bot) => !isLongDown(bot)), ...rare]
}

let timers: NodeJS.Timeout[] = []
export default function startChecking() {
  timers = [
    setTimeout(() => void check(), initialCheckTimeout * 1000),
    setInterval(() => void check(), checkingInterval * 1000),
  ]
}

export function stopChecking() {
  timers.forEach(clearTimeout)
  stopResolvingChecks()
}

let checking = false
export async function check() {
  if (checking) {
    return
  }
  checking = true
  try {
    console.log('Checking bots...')
    try {
      await loadPeersFromDialogs()
    } catch (error) {
      // The next pass goes on with loading, this one checks the bots it can
      console.error('Failed to load dialogs:', error.message)
    }
    const subscribers = await countSubscribers()
    const subscribersOf = (bot: Bot) => subscribers.get(bot.username) || 0
    // The most awaited statuses first
    const allBots = (await getBots()).sort(
      (a, b) => subscribersOf(b) - subscribersOf(a)
    )
    const bots = pickBotsToCheck(allBots)
    const unresolved = allBots.filter((bot) => !hasPeer(bot.telegramId))
    const awaited = unresolved.filter(subscribersOf)
    console.log(
      `Found ${allBots.length} bots, checking ${bots.length}; no access hash for ${unresolved.length}, ${awaited.length} of them with subscribers`
    )
    const toResolve = bots.filter((bot) => !hasPeer(bot.telegramId))
    while (bots.length) {
      const botsToCheck = bots.splice(0, checkStep)
      await Promise.all(botsToCheck.map((bot) => checkBotAndDoSendout(bot)))
      await delay(2 + secondsOfFloodWaitLeft())
    }
    // A lookup stopped by a flood wait or a lost connection says nothing about the bot, so it keeps
    // its place in the queue
    if (isResolvingPaused()) {
      toResolve.forEach((bot) => lastTried.delete(bot.telegramId))
    }
    console.log('Finished checking bots')
  } catch (error) {
    console.error(error)
  } finally {
    checking = false
  }
}
