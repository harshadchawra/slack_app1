require('dotenv').config();
const { App, LogLevel } = require('@slack/bolt');
const axios = require('axios');
const express = require('express');
const expressApp = express();
expressApp.use(express.json());

const CASE_TABLE = 'sn_customerservice_case';
const CONTACT_TABLE = 'customer_contact';

// ─── CACHE FOR DYNAMIC DROPDOWNS ────────────────────────────────────────────
let cachedFormTypeOptions = null;
let formTypeCacheTime = 0;
const CACHE_DURATION = 60 * 1000; // 60 seconds

// ─── SLACK APP ───────────────────────────────────────────────────────────────
const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  socketMode: true,
  appToken: process.env.SLACK_APP_TOKEN,
  logLevel: LogLevel.INFO,
});

// ─── HELPER: GET SLACK USER INFO ─────────────────────────────────────────────
async function getSlackUserInfo(client, userId) {
  const userInfo = await client.users.info({ user: userId });
  const user = userInfo.user;
  const isExternal = user.team_id !== process.env.SLACK_TEAM_ID;
  const email = user.profile?.email || null;
  const name = user.profile?.real_name || user.name || null;
  return { isExternal, email, name, slackId: userId };
}

// ─── HELPER: GET ADMIN TOKEN ─────────────────────────────────────────────────
async function getAdminToken() {
  try {
    const response = await axios.post(
      `${process.env.SNOW_INSTANCE}/oauth_token.do`,
      new URLSearchParams({
        grant_type: 'password',
        client_id: process.env.SNOW_CLIENT_ID,
        client_secret: process.env.SNOW_CLIENT_SECRET,
        username: process.env.SNOW_ADMIN_USER,
        password: process.env.SNOW_ADMIN_PASS,
        scope: 'useraccount',
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    return response.data.access_token;
  } catch (err) {
    console.error('ServiceNow auth error:', err.response?.data || err.message);
    throw new Error('Failed to authenticate with ServiceNow');
  }
}

// ─── HELPER: FIND OR CREATE CONTACT ──────────────────────────────────────────
async function findOrCreateContact(adminToken, { name, email, company, slackId }) {
  const headers = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };

  const searchRes = await axios.get(
    `${process.env.SNOW_INSTANCE}/api/now/table/${CONTACT_TABLE}?sysparm_query=email=${encodeURIComponent(email)}&sysparm_limit=1`,
    { headers }
  );

  if (searchRes.data.result.length > 0) {
    console.log('Existing contact found:', searchRes.data.result[0].sys_id);
    return searchRes.data.result[0].sys_id;
  }

  const nameParts = (name || '').trim().split(' ');
  const firstName = nameParts[0] || '';
  const lastName = nameParts.slice(1).join(' ') || '';

  const createRes = await axios.post(
    `${process.env.SNOW_INSTANCE}/api/now/table/${CONTACT_TABLE}`,
    {
      first_name: firstName,
      last_name: lastName,
      email,
      company: company || '',
      u_slack_id: slackId,
      source: 'Slack Integration',
    },
    { headers }
  );

  console.log('New contact created:', createRes.data.result.sys_id);
  return createRes.data.result.sys_id;
}

// ─── HELPER: BUILD LOGIN URL ──────────────────────────────────────────────────
function buildLoginUrl(isExternal) {
  if (isExternal) {
    return `${process.env.SNOW_EXTERNAL_INSTANCE}/login_with_sso.do?glide_sso_id=${process.env.SNOW_EXTERNAL_SSO_ID}`;
  } else {
    return `${process.env.SNOW_INSTANCE}/login_with_sso.do?glide_sso_id=${process.env.SNOW_INTERNAL_SSO_ID}`;
  }
}

// ─── HELPER: PUBLISH HOME TAB ─────────────────────────────────────────────────
async function publishHomeTab(client, userId, isExternal) {
  const accountType = isExternal ? 'External Partner' : 'Internal Employee';
  const loginUrl = buildLoginUrl(isExternal);

  await client.views.publish({
    user_id: userId,
    view: {
      type: 'home',
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: 'ServiceNow Case Bot' },
        },
        { type: 'divider' },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `Welcome${isExternal ? ', Partner' : ''}!\nCreate a ServiceNow case directly from Slack.\nYou can also login to ServiceNow to view and manage your cases.`,
          },
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Create Case' },
              style: 'primary',
              action_id: 'open_case_modal',
              value: JSON.stringify({ source: 'home' })
            },
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Login to ServiceNow' },
              action_id: 'login_servicenow',
              url: loginUrl,
            },
          ],
        },
        { type: 'divider' },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Account type:* ${accountType}\n*How to use:* Mention me with \"case\" in any channel to get started!`,
          },
        },
      ],
    },
  });
}

// ─── HOME TAB ─────────────────────────────────────────────────────────────────
app.event('app_home_opened', async ({ event, client }) => {
  try {
    const { isExternal } = await getSlackUserInfo(client, event.user);
    await publishHomeTab(client, event.user, isExternal);
  } catch (err) {
    console.error('Home tab error:', err.message);
  }
});

// ─── APP MENTION HANDLER ─────────────────────────────────────────────────────
app.event('app_mention', async ({ event, client, logger }) => {
  const userId = event.user;
  const channelId = event.channel;
  const threadTs = event.thread_ts || event.ts; // always stay in the right thread

  let messageText = event.text.toLowerCase();
  const botUserId = process.env.SLACK_BOT_USER_ID;
  messageText = messageText.replace(new RegExp(`<@${botUserId}>`, 'g'), '');
  messageText = messageText.replace(/@servicenow case bot/gi, '');
  messageText = messageText.trim();

  logger.info(`Mention from ${userId}: "${messageText}"`);

  if (!messageText.includes('case')) {
    logger.info('No "case" keyword, ignoring');
    return;
  }

  // 🔍 Check if this thread already has a linked case
  try {
    const adminToken = await getAdminToken();
    const searchUrl = `${process.env.SNOW_INSTANCE}/api/now/table/${CASE_TABLE}?sysparm_query=u_slack_channel_id=${channelId}^u_slack_thread_timestamp=${threadTs}&sysparm_limit=1`;
    const searchResponse = await axios.get(searchUrl, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });

    if (searchResponse.data.result.length > 0) {
      const existingCase = searchResponse.data.result[0];
      const caseNumber = existingCase.number;
      const caseSysId = existingCase.sys_id;

      // Get user type for the link
      const { isExternal } = await getSlackUserInfo(client, userId);
      let caseUrl;
      if (isExternal) {
        caseUrl = `${process.env.SNOW_EXTERNAL_INSTANCE}/csm?id=csm_ticket&table=${CASE_TABLE}&sys_id=${caseSysId}`;
      } else {
        caseUrl = `${process.env.SNOW_INSTANCE}/now/cwf/agent/record/${CASE_TABLE}/${caseSysId}`;
      }

      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: `This thread is already linked to case ${caseNumber}. Please start a new thread for a new case.`,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `This thread is already linked to case *${caseNumber}*. Please start a new thread if you need to report a different issue.`
            }
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: 'View Case Details' },
                action_id: 'view_case_details',
                value: JSON.stringify({ caseNumber, caseSysId })
              }
            ]
          }
        ]
      });

      logger.info('Duplicate case prevention – informed user about existing case ' + caseNumber);
      return;
    }
  } catch (err) {
    logger.error('Error checking for existing case: ' + err.message);
    // If the check fails, we still block creation to be safe – otherwise duplicates could slip through.
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: 'I’m unable to verify whether a case already exists in this thread. Please try again in a moment.'
    });
    return;
  }

  // No existing case – proceed with the normal flow
  try {
    const { name } = await getSlackUserInfo(client, userId);
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: `Hey ${name || '<@' + userId + '>'}! I can help you create a ServiceNow case.`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `Hey ${name || '<@' + userId + '>'}! I can help you create a ServiceNow case.`
          }
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'Create New Case' },
              style: 'primary',
              action_id: 'open_case_modal',
              value: JSON.stringify({
                channelId: channelId,
                threadTs: threadTs,
                userId: userId,
                source: 'mention'
              })
            }
          ]
        }
      ]
    });
    logger.info('Button message sent');
  } catch (err) {
    logger.error('Error responding to mention:', err);
  }
});

async function getFormTypeOptions() {
  const now = Date.now();
  if (cachedFormTypeOptions && (now - formTypeCacheTime) < CACHE_DURATION) {
    console.log('Using cached form type options');
    return cachedFormTypeOptions;
  }

  console.log('Fetching form types from sys_choice table');
  const adminToken = await getAdminToken();  // reuse existing OAuth token

  const headers = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const table = 'sys_choice';
  const query = `name=${CASE_TABLE}^element=u_form_type^inactive=false`;
  const url = `${process.env.SNOW_INSTANCE}/api/now/table/${table}?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=label,value,sequence&sysparm_limit=100`;

  try {
    const response = await axios.get(url, { headers });
    const records = response.data.result;

    const options = records
      .map(r => ({
        text: { type: 'plain_text', text: r.label },
        value: r.value,
      }))
      .sort((a, b) => a.text.text.localeCompare(b.text.text));;

    if (options.length === 0) {
      options.push({
        text: { type: 'plain_text', text: 'No form types available' },
        value: 'none',
      });
    }

    cachedFormTypeOptions = options;
    formTypeCacheTime = now;
    return options;
  } catch (err) {
    console.error('Failed to fetch form types:', err.message);
    if (err.response) {
      console.error('Status:', err.response.status);
    }
    // Fallback
    if (cachedFormTypeOptions) return cachedFormTypeOptions;
    return [{ text: { type: 'plain_text', text: 'Unable to load types' }, value: 'none' }];
  }
}

// ─── BUTTON ACTION - Opens the modal with dynamic form type ───────────────────
app.action('open_case_modal', async ({ ack, body, client, logger }) => {
  await ack();

  const userId = body.user.id;
  const actionValue = body.actions[0].value;
  const metadata = JSON.parse(actionValue || '{}');

  logger.info('Button clicked, opening modal for user: ' + userId);

  try {
    const { email, name, isExternal } = await getSlackUserInfo(client, userId);
    const adminToken = await getAdminToken();

    // Try to fetch dynamic form type options; fallback if fails
    let formTypeOptions;
    try {
      formTypeOptions = await getFormTypeOptions(adminToken);
    } catch (err) {
      logger.error('Failed to fetch form type choices: ' + err.message);
      formTypeOptions = [{ text: { type: 'plain_text', text: 'Could not load form types' }, value: '' }];
    }

    // Ensure we have at least one option
    if (!formTypeOptions || formTypeOptions.length === 0) {
      formTypeOptions = [{ text: { type: 'plain_text', text: 'No form types available' }, value: '' }];
    }

    const blocks = [
      {
        type: 'input',
        block_id: 'form_type',
        label: { type: 'plain_text', text: 'Please choose your issue below' },
        element: {
          type: 'static_select',
          action_id: 'form_type_select',
          placeholder: { type: 'plain_text', text: 'Select a form type' },
          options: formTypeOptions
        }
      },
      {
        type: 'input',
        block_id: 'issue_title',
        label: { type: 'plain_text', text: 'Issue Summary' },
        element: {
          type: 'plain_text_input',
          action_id: 'issue_title_input',
          placeholder: { type: 'plain_text', text: 'e.g. Unable to login to mobile app' }
        }
      },
      {
        type: 'input',
        block_id: 'issue_description',
        label: { type: 'plain_text', text: 'Please describe your issue' },
        element: {
          type: 'plain_text_input',
          action_id: 'issue_desc_input',
          multiline: true,
          placeholder: { type: 'plain_text', text: 'Please provide as much detail as possible...' }
        }
      },
      {
        type: 'input',
        block_id: 'drivewealth_account',
        label: { type: 'plain_text', text: 'Drivewealth Account#' },
        element: {
          type: 'plain_text_input',
          action_id: 'account_input',
          placeholder: { type: 'plain_text', text: 'e.g. abcd123456' }
        },
        hint: { type: 'plain_text', text: 'Format: 4 letters followed by 6 digits (e.g., abcd123456)' }
      }
    ];

    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'create_case_modal',
        private_metadata: JSON.stringify({
          ...metadata,
          email: email,
          userId: userId,
          userName: name,
          isExternal: isExternal
        }),
        title: { type: 'plain_text', text: 'Create Support Case' },
        submit: { type: 'plain_text', text: 'Submit Case' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: blocks
      }
    });

    logger.info('Modal opened with dynamic form type dropdown');
  } catch (err) {
    logger.error('Failed to open modal: ' + err.message);
    // Notify the user that the form could not be opened
    try {
      await client.chat.postMessage({
        channel: metadata.channelId || userId,
        thread_ts: metadata.threadTs,
        text: 'Sorry, I could not open the case creation form. Please try again later.'
      });
    } catch (e) { /* ignore */ }
  }
});

// ─── VIEW CASE DETAILS BUTTON (DYNAMIC URL PER USER) ─────────────────────────
app.action('view_case_details', async ({ ack, body, client, logger }) => {
  await ack();

  const userId = body.user.id;
  const actionValue = JSON.parse(body.actions[0].value);
  const caseSysId = actionValue.caseSysId;
  const caseNumber = actionValue.caseNumber;

  try {
    // Determine user type of the person CLICKING the button
    const { isExternal } = await getSlackUserInfo(client, userId);

    let caseUrl;
    if (isExternal) {
      caseUrl = `${process.env.SNOW_EXTERNAL_INSTANCE}/csm?id=csm_ticket&table=${CASE_TABLE}&sys_id=${caseSysId}`;
    } else {
      caseUrl = `${process.env.SNOW_INSTANCE}/now/cwf/agent/record/${CASE_TABLE}/${caseSysId}`;
    }

    // Send ephemeral message with the correct link – only visible to the clicker
    await client.chat.postEphemeral({
      channel: body.channel.id,
      user: userId,
      thread_ts: body.message.thread_ts,
      text: `Open case ${caseNumber}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `Open case *${caseNumber}* in ServiceNow`
          }
        },
        {
          type: 'actions',
          elements: [
            {
              type: 'button',
              text: { type: 'plain_text', text: 'View Case' },
              url: caseUrl,
              action_id: 'open_case_link'
            }
          ]
        }
      ]
    });

  } catch (err) {
    logger.error('Error handling view case click:', err);
  }
});

// ─── MODAL SUBMIT - With Validation and ServiceNow Integration ────────────────
app.view('create_case_modal', async ({ ack, view, client, logger, body }) => {
  const vals = view.state.values;
  const metadata = JSON.parse(view.private_metadata);

  const shortDescription = vals.issue_title.issue_title_input.value;
  const description = vals.issue_description.issue_desc_input.value;
  const drivewealthAccount = vals.drivewealth_account.account_input.value.trim();
  const formType = vals.form_type?.form_type_select?.selected_option?.value || '';

  // Drivewealth Account# validation
  const accountRegex = /^[a-zA-Z]{4}[0-9]{6}$/;
  if (!accountRegex.test(drivewealthAccount)) {
    await ack({
      response_action: 'errors',
      errors: {
        drivewealth_account: 'Please enter a valid Drivewealth Account# (4 letters + 6 digits, e.g., abcd123456)'
      }
    });
    return;
  }

  await ack();

  logger.info('Case submission - Validation passed');
  logger.info('  Issue: ' + shortDescription);
  logger.info('  Account#: ' + drivewealthAccount);
  logger.info('  Form Type: ' + formType);

  try {
    const userName = metadata.userName || metadata.userId;
    const email = metadata.email;

    const adminToken = await getAdminToken();
    logger.info('ServiceNow authenticated');

    const casePayload = {
      short_description: shortDescription,
      description: description,
      u_drivewealth_account: drivewealthAccount,
      u_form_type: formType,
      priority: '3',
      u_slack_channel_id: metadata.channelId || '',
      u_slack_thread_timestamp: metadata.threadTs || '',
      u_slack_user_id: metadata.userId,
      work_notes: `Submitted via Slack\n` +
        `Name: ${userName}\n` +
        `Email: ${email || 'Not provided'}\n` +
        `Slack ID: ${metadata.userId}\n` +
        `Drivewealth Account#: ${drivewealthAccount}\n` +
        `Form Type: ${formType}`
    };

    if (email) {
      try {
        const contactSysId = await findOrCreateContact(adminToken, {
          name: userName,
          email: email,
          company: 'Drivewealth',
          slackId: metadata.userId,
        });
        casePayload.contact = contactSysId;
        casePayload.opened_by = contactSysId;
      } catch (err) {
        logger.warn('Could not link contact: ' + err.message);
      }
    }

    const response = await axios.post(
      `${process.env.SNOW_INSTANCE}/api/now/table/${CASE_TABLE}`,
      casePayload,
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
      }
    );

    const caseNumber = response.data.result.number;
    const caseSysId = response.data.result.sys_id;

    logger.info(`Case ${caseNumber} created successfully`);

    //const portalInstance = process.env.SNOW_EXTERNAL_INSTANCE || process.env.SNOW_INSTANCE;
    
    // Determine user type from metadata
    const isExternal = metadata.isExternal || false;

    let caseUrl;
    if (isExternal) {
      // External partner portal URL
      caseUrl = `${process.env.SNOW_EXTERNAL_INSTANCE}/csm?id=csm_ticket&table=${CASE_TABLE}&sys_id=${caseSysId}`;
    } else {
      // Internal agent CSM workspace URL
      caseUrl = `${process.env.SNOW_INSTANCE}/now/cwf/agent/record/${CASE_TABLE}/${caseSysId}`;
    }

    const confirmationBlocks = [
  {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*Case ${caseNumber}* has been created.`
    }
  },
  {
    type: 'section',
    fields: [
      {
        type: 'mrkdwn',
        text: `*Short Description*\n${shortDescription}`
      },
      {
        type: 'mrkdwn',
        text: `*Form Type*\n${formType || 'Not specified'}`
      }
    ]
  },
  {
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'View Case Details' },
        action_id: 'view_case_details',
        value: JSON.stringify({
        caseNumber: caseNumber,
        caseSysId: caseSysId,
        isExternalCreator: isExternal   // original, but we'll ignore this
      })
      }
    ]
  },
  {
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: 'You’ll receive updates in this thread.'
      }
    ]
  }
];

    const confirmationMessage = {
      channel: metadata.channelId || metadata.userId,
      text: `Case ${caseNumber} created: ${shortDescription}`,
      blocks: confirmationBlocks
    };

    if (metadata.threadTs) {
      confirmationMessage.thread_ts = metadata.threadTs;
    }

    await client.chat.postMessage(confirmationMessage);
    logger.info('Confirmation sent');

  } catch (err) {
    logger.error('Error creating case: ' + (err.response?.data?.error?.message || err.message));

    const errorMessage = {
      channel: metadata.channelId || metadata.userId,
      text: `Failed to create case: ${err.response?.data?.error?.message || err.message}`
    };

    if (metadata.threadTs) {
      errorMessage.thread_ts = metadata.threadTs;
    }

    await client.chat.postMessage(errorMessage);
  }
});

// ─── THREAD REPLY HANDLER ─────────────────────────────────────────────────────
app.message(async ({ message, client, logger }) => {
  if (!message.thread_ts || message.thread_ts === message.ts) return;
  if (message.subtype === 'bot_message' || message.bot_id) return;
  if (!message.text) return;

  if (message.text.includes(`<@${process.env.SLACK_BOT_USER_ID}>`)) {
    logger.info('Ignoring thread message that mentions the bot, not adding as comment');
    return;
  }

  const channelId = message.channel;
  const threadTs = message.thread_ts;
  const replyText = message.text;
  const userId = message.user;

  logger.info('Thread reply detected');

  try {
    const { name } = await getSlackUserInfo(client, userId);
    const userName = name || userId;
    const adminToken = await getAdminToken();

    const searchResponse = await axios.get(
      `${process.env.SNOW_INSTANCE}/api/now/table/${CASE_TABLE}?sysparm_query=u_slack_channel_id=${channelId}^u_slack_thread_timestamp=${threadTs}&sysparm_limit=1`,
      { headers: { 'Authorization': `Bearer ${adminToken}` } }
    );

    if (searchResponse.data.result.length === 0) {
      logger.info('No case found for this thread');
      return;
    }

    const caseRecord = searchResponse.data.result[0];
    const commentText = `*${userName}* (via Slack):\n${replyText}`;

    await axios.patch(
      `${process.env.SNOW_INSTANCE}/api/now/table/${CASE_TABLE}/${caseRecord.sys_id}`,
      { comments: commentText },
      { headers: { 'Authorization': `Bearer ${adminToken}`, 'Content-Type': 'application/json' } }
    );

    logger.info(`Reply synced to case ${caseRecord.number}`);

    try {
      await client.reactions.add({ channel: channelId, name: 'white_check_mark', timestamp: message.ts });
    } catch (e) { /* ignore */ }

  } catch (err) {
    logger.error('Error syncing reply: ' + err.message);
  }
});

// ─── WEBHOOK ENDPOINT ─────────────────────────────────────────────────────────
expressApp.post('/snow-update', async (req, res) => {
  console.log('Raw body received');

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) {
      return res.status(200).json({ ok: false, error: 'Invalid JSON' });
    }
  }

    const { caseNumber, caseUrl, channelId, threadTs, message, author, updateType, caseSysId } = body;

  console.log('ServiceNow update received:', { caseNumber, updateType, author, channelId, threadTs });

  if (!channelId || !threadTs || !caseSysId) {
    return res.status(200).json({ error: 'Missing channelId, threadTs, or caseSysId' });
  }

  try {
  let icon = '🔔';
  let title = 'Update';

  switch(updateType) {
    case 'work_note':
      icon = '📝';
      title = 'Work Note';
      break;
    case 'comment':
      icon = '💬';
      title = 'Comment';
      break;
    case 'status_change':
      icon = '📊';
      title = 'Status Update';
      break;
  }

  const authorText = author ? ` by *${author}*` : '';

  // Simple text-only message — no blocks for now
  await app.client.chat.postMessage({
    token: process.env.SLACK_BOT_TOKEN,
    channel: channelId,
    thread_ts: threadTs,
    text: `${icon} *${title}*${authorText} • \`${caseNumber}\`\n${message}`
  });

  console.log('Slack notification sent');
  res.json({ ok: true });
} catch (err) {
  console.error('Error sending to Slack: ' + err.message);
  res.status(200).json({ error: err.message });
}
});

// ─── START ────────────────────────────────────────────────────────────────────
(async () => {
  await app.start();
  console.log('ServiceNow Case Bot is running!');
  try {
    await getFormTypeOptions();
    console.log('Form types pre-loaded');
  } catch (err) {
    console.error('Pre-load failed:', err.message);
  }
  const PORT = process.env.PORT || 3000;
  expressApp.listen(PORT, () => {
    console.log(`Webhook server running on port ${PORT}`);
  });
})();