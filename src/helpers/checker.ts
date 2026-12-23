import { Bot, getBots } from '@/models/Bot'
import { checkBotAndDoSendout, stopResolvingChecks } from '@/helpers/checkBot'
import {
  hasPeer,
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
const unresolvedPerPass = 3
const day = 24 * 60 * 60 * 1000
const lastTried = new Map<number, number>()

export function pickBotsToCheck<
  T extends Pick<Bot, 'telegramId' | 'isDown' | 'downSince' | 'lastChecked'>
>(bots: T[]) {
  const dayAgo = Date.now() - day
  const isLongDown = (bot: T) => bot.isDown && !(+bot.downSince > dayAgo)
  const wasTried = (bot: T) => lastTried.get(bot.telegramId) > dayAgo
  const reachable = bots.filter((bot) => hasPeer(bot.telegramId))
  const rare = [
    ...reachable
      .filter(
        (bot) => isLongDown(bot) && +bot.lastChecked < dayAgo && !wasTried(bot)
      )
      .slice(0, longDownPerPass),
    ...bots
      .filter((bot) => !hasPeer(bot.telegramId) && !wasTried(bot))
      .slice(0, unresolvedPerPass),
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
    const allBots = await getBots()
    const bots = pickBotsToCheck(allBots)
    console.log(
      `Found ${allBots.length} bots (${
        allBots.filter((bot) => !hasPeer(bot.telegramId)).length
      } without an access hash), checking ${bots.length}`
    )
    while (bots.length) {
      const botsToCheck = bots.splice(0, checkStep)
      await Promise.all(botsToCheck.map((bot) => checkBotAndDoSendout(bot)))
      await delay(2 + secondsOfFloodWaitLeft())
    }
    console.log('Finished checking bots')
  } catch (error) {
    console.error(error)
  } finally {
    checking = false
  }
}
