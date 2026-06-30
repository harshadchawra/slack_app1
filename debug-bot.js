require('dotenv').config();
const { App, LogLevel } = require('@slack/bolt');

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  socketMode: true,
  appToken: process.env.SLACK_APP_TOKEN,
  logLevel: LogLevel.DEBUG,
});

// Log ALL incoming events
app.use(async ({ logger, context, next }) => {
  logger.info('🔔 MIDDLEWARE: Event received', context);
  await next();
});

// Listen for ALL messages (including bot's own)
app.message(/.*/, async ({ message, client, logger }) => {
  logger.info('📨 MESSAGE EVENT:', JSON.stringify(message, null, 2));
  
  // Don't respond to bot's own messages
  if (message.subtype === 'bot_message' || message.bot_id) {
    logger.info('🤖 Ignoring bot message');
    return;
  }
  
  logger.info('👤 Human message detected:', message.text);
  
  try {
    await client.chat.postMessage({
      channel: message.channel,
      text: `Echo: ${message.text}`,
    });
    logger.info('✅ Echo sent');
  } catch (err) {
    logger.error('❌ Failed to send echo:', err);
  }
});

// App mention handler
app.event('app_mention', async ({ event, client, logger }) => {
  logger.info('🎯 APP_MENTION EVENT:', JSON.stringify(event, null, 2));
  
  try {
    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `I was mentioned! Text: ${event.text}`,
    });
    logger.info('✅ Mention response sent');
  } catch (err) {
    logger.error('❌ Failed to respond to mention:', err);
  }
});

// Log ALL events
app.event(/.*/, async ({ logger, event }) => {
  logger.info('📡 EVENT:', event.type, JSON.stringify(event, null, 2));
});

(async () => {
  await app.start();
  console.log('⚡ Debug bot running!');
})();