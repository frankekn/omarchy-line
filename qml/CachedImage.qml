import QtQuick

Image {
  id: cachedImage
  required property var panel
  property string remoteSource: ""
  property string registeredSource: ""
  property bool downloadFailed: panel.imagePaths[remoteSource] === ""
  // 重抓只補一次：檔案還在、內容卻壞掉的時候，daemon 只 stat 大小，第二次回的
  // 還是同一條路徑 —— 不擋就是一個畫不出來、又一直重抓的迴圈。
  property bool refetched: false
  source: remoteSource.indexOf("file://") === 0 ? remoteSource
    : (panel.imagePaths[remoteSource] || "")
  function syncConsumer() {
    if (cachedImage.registeredSource === cachedImage.remoteSource) return
    if (cachedImage.registeredSource) panel.releaseImage(cachedImage.registeredSource)
    cachedImage.registeredSource = cachedImage.remoteSource
    if (cachedImage.registeredSource) panel.retainImage(cachedImage.registeredSource)
  }
  onRemoteSourceChanged: {
    cachedImage.refetched = false
    // A literal source can be assigned before the panel binding is ready.
    // Component.onCompleted registers the initial source in that case.
    if (!panel) return
    cachedImage.syncConsumer()
    panel.fetchImage(remoteSource)
  }
  Component.onCompleted: {
    cachedImage.syncConsumer()
    panel.fetchImage(remoteSource)
  }
  Component.onDestruction: panel.releaseImage(cachedImage.registeredSource)
  onStatusChanged: {
    // remoteSource 本身就是 file:// 的那幾個是下載好的原檔，不歸這個快取管，
    // 忘掉也問不回來。抓失敗那一筆存的是空字串，source 是空的畫不出 Error，
    // 破圖的標記照舊由 downloadFailed 出面。
    if (cachedImage.status !== Image.Error || cachedImage.refetched) return
    if (cachedImage.remoteSource.indexOf("file://") === 0) return
    cachedImage.refetched = true
    panel.forgetImage(cachedImage.remoteSource)
    panel.fetchImage(cachedImage.remoteSource, true)
  }
  // socket 物件是會被重造的（sockLoader），訊號掛在 panel 的衍生值上，
  // 不掛在那顆命比 binding 還短的物件上。
  Connections {
    target: cachedImage.panel
    function onSockConnectedChanged() {
      if (cachedImage.panel.sockConnected) cachedImage.panel.fetchImage(cachedImage.remoteSource)
    }
  }
}
