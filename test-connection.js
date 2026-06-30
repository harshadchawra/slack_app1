require('dotenv').config();
const { App, LogLevel } = require('@slack/bolt');

console.log('🚀 Starting bot...');
console.log('Bot Token exists:', !!process.env.SLACK_BOT_TOKEN);
console.log('App Token exists:', !!process.env.SLACK_APP_TOKEN);
console.log('Signing Secret exists:', !!process.env.SLACK_SIGNING_SECRET);

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  socketMode: true,
  appToken: process.env.SLACK_APP_TOKEN,  // This is the missing piece!
  logLevel: LogLevel.DEBUG,
});

// Simple message listener for ANY message
app.message(async ({ message, client, logger }) => {
  logger.info('📨 Message received:', message.text);
  
  // Only respond to "hello" to avoid spam
  if (message.text && message.text.toLowerCase().includes('hello')) {
    await client.chat.postMessage({
      channel: message.channel,
      text: '👋 Bot is alive and listening!',
    });
  }
});

// Mention handler
app.event('app_mention', async ({ event, client, logger }) => {
  logger.info('🎯 MENTION RECEIVED!', event.text);
  
  await client.chat.postMessage({
    channel: event.channel,
    thread_ts: event.ts,
    text: `I heard you mention me! You said: "${event.text}"`,
  });
});

(async () => {
  try {
    await app.start();
    console.log('⚡ Test bot is running in Socket Mode!');
    console.log('📊 Try mentioning @ServiceNow Case Bot in Slack');
  } catch (error) {
    console.error('❌ Failed to start:', error.message);
  }
})();