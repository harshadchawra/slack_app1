const axios = require('axios');

async function testWebhook() {
  // GET THESE FROM SLACK RIGHT NOW:
  const testData = {
    caseNumber: 'CS0366875',
    caseUrl: 'https://drivewealthtest.service-now.com/nav_to.do?uri=sn_customerservice_case.do?sys_id=ACTUAL_SYS_ID',
    channelId: 'C0ASD830XSQ',     // ← REPLACE: Copy from channel link
    threadTs: '1776508265.998759', // ← REPLACE: Copy from message link
    message: '🧪 Test work note from ServiceNow',
    updateType: 'work_note'
  };
  
  console.log('📤 Sending test webhook...');
  console.log('Channel:', testData.channelId);
  console.log('Thread:', testData.threadTs);
  
  try {
    const response = await axios.post('https://drop-down-thrive-happiest.ngrok-free.dev/snow-update', testData);
    console.log('✅ Success! Check Slack for the message.');
    console.log('Response:', response.data);
  } catch (err) {
    console.error('❌ Failed!');
    if (err.response) {
      console.error('Error:', err.response.data);
    } else {
      console.error('Error:', err.message);
    }
  }
}

testWebhook();