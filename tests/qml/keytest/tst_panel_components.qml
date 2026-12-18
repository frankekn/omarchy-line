// Keep the host id different from the plugin's: an accidental lookup of a
// parent context id must fail even when the component loads in Panel.qml.
import QtQuick
import QtTest
import "../../../qml" as Line

Item {
  id: host
  width: 300; height: 300
  property bool sockConnected: false
  property var imagePaths: ({})
  property var consumers: []
  property var requests: []
  property int scrolls: 0
  function retainImage(url) { consumers = consumers.concat([url]) }
  function releaseImage(url) { consumers = consumers.filter(s => s !== url) }
  function fetchImage(url) { if (url) requests = requests.concat([url]) }
  function wheelScroll(view, angle, pixel) {
    if (view === flick && angle === -120 && pixel === 0) scrolls++
  }

  Component {
    id: picture
    Line.CachedImage { panel: host; remoteSource: "first" }
  }

  Flickable {
    id: flick
    anchors.fill: parent
    contentHeight: 1200
    Line.WheelSpeed { panel: host; view: flick }
  }

  TestCase {
    name: "PanelComponents"
    when: windowShown

    function test_rebindAndRelease() {
      const image = picture.createObject(host)
      verify(image !== null)
      compare(host.consumers, ["first"])
      image.remoteSource = "second"
      compare(host.consumers, ["second"])
      host.requests = []
      host.sockConnected = true
      compare(host.requests, ["second"])
      image.destroy()
      tryCompare(host, "consumers", [])
      host.sockConnected = false
      host.sockConnected = true
      compare(host.requests, ["second"])
    }

    function test_wheelAfterScrolling() {
      flick.contentY = 550
      mouseWheel(host, 30, 100, 0, -120)
      tryCompare(host, "scrolls", 1)
    }
  }
}
