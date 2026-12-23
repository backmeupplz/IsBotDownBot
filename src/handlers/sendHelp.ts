import { InlineKeyboard } from 'grammy'
import Context from '@/models/Context'

const plaintextUrl =
  'https://getplaintext.org/?utm_source=isbotdownbot&utm_medium=telegram&utm_campaign=help-isbotdownbot'

export default function sendHelp(ctx: Context) {
  return ctx.reply(ctx.i18n.t('help'), {
    parse_mode: 'HTML',
    // Private chats only: in groups the bot is an admin tool
    reply_markup:
      ctx.chat?.type === 'private'
        ? new InlineKeyboard().url(ctx.i18n.t('plaintext'), plaintextUrl)
        : undefined,
  })
}
