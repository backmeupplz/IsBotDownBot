// GramJS loads htmlparser2 with require(), but package.json overrides it with a later, ESM-only major
const assert = require('assert')
const { test } = require('node:test')
const { HTMLParser } = require('telegram/extensions/html')

test('GramJS parses HTML with the overridden htmlparser2', () => {
  const [text, entities] = HTMLParser.parse(
    '<b>a &lt; b</b> <a href="https://t.me/?a=1&amp;b=2">link</a>'
  )
  assert.strictEqual(text, 'a < b link')
  assert.deepStrictEqual(
    entities.map(({ className, offset, length, url }) => [
      className,
      offset,
      length,
      url,
    ]),
    [
      ['MessageEntityBold', 0, 5, undefined],
      ['MessageEntityTextUrl', 6, 4, 'https://t.me/?a=1&b=2'],
    ]
  )
})
