// On install or update, bring already-open YouTube tabs up to date so nobody has
// to reload them. The fresh content script retires the outdated copy itself.
chrome.runtime.onInstalled.addListener(async () => {
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
  for (const tab of tabs) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/bridge.js'], world: 'MAIN' });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/shared.js', 'src/content.js'] });
    } catch {
      // Tab is discarded, still loading, or showing an error page. It picks up the script on its next load.
    }
  }
});
