require('dotenv').config();
const axios = require('axios');

async function testServiceNow() {
  try {
    // Test authentication
    const authResponse = await axios.post(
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
    
    console.log('✅ Authentication successful!');
    const token = authResponse.data.access_token;
    
    // Test creating a case
    const caseResponse = await axios.post(
      `${process.env.SNOW_INSTANCE}/api/now/table/sn_customerservice_case`,
      {
        short_description: 'Test case from Slack bot',
        description: 'This is a test case to verify the integration works.',
        priority: '3',
        work_notes: 'Created via test script'
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      }
    );
    
    console.log('✅ Test case created!');
    console.log('Case Number:', caseResponse.data.result.number);
    console.log('Case Sys ID:', caseResponse.data.result.sys_id);
    
  } catch (err) {
    console.error('❌ Error:', err.response?.data || err.message);
  }
}

testServiceNow();