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
  property bool smoothScroll: false
  property int steps: 0
  function wheelDistance(angle, pixel) { return angle / 2 }
  function scrollBy(view, distance) {
    const y = Math.max(0, Math.min(view.contentHeight - view.height, view.contentY - distance))
    if (y === view.contentY) return false
    steps++
    view.contentY = y
    return true
  }

  Component {
    id: picture
    Line.CachedImage { panel: host; remoteSource: "first" }
  }

  Flickable {
    id: flick
    anchors.fill: parent
    contentHeight: 1200
    Line.WheelSpeed { id: wheel; panel: host; view: flick }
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

    function init() {
      host.smoothScroll = false
      host.scrolls = 0
      host.steps = 0
      wheel.stop()
      wheel.lastWheelAt = 0
    }

    function test_wheelGlides() {
      host.smoothScroll = true
      flick.contentY = 300
      mouseWheel(host, 30, 100, 0, -120)
      compare(flick.contentY, 300)
      tryCompare(wheel, "remaining", 0)
      fuzzyCompare(flick.contentY, 360, 0.01)
      verify(host.steps > 2)
      compare(host.scrolls, 0)
    }

    function test_glideFollowsAMovedList() {
      host.smoothScroll = true
      flick.contentY = 300
      mouseWheel(host, 30, 100, 0, 120)
      verify(wheel.climbing)
      flick.contentY += 400
      tryCompare(wheel, "remaining", 0)
      fuzzyCompare(flick.contentY, 640, 0.01)
    }

    function test_glideStopsAtTheEnd() {
      host.smoothScroll = true
      flick.contentY = 20
      mouseWheel(host, 30, 100, 0, 120)
      tryCompare(wheel, "remaining", 0)
      compare(flick.contentY, 0)
    }

    function test_reverseStartsFromHere() {
      host.smoothScroll = true
      flick.contentY = 300
      mouseWheel(host, 30, 100, 0, -120)
      wheel.lastWheelAt = 0
      mouseWheel(host, 30, 100, 0, 120)
      compare(wheel.remaining, 60)
    }

    function test_streamAndSmallStepsAreDirect() {
      host.smoothScroll = true
      flick.contentY = 300
      mouseWheel(host, 30, 100, 0, -20)
      compare(wheel.remaining, 0)
      wheel.lastWheelAt = Date.now()
      mouseWheel(host, 30, 100, 0, -120)
      compare(wheel.remaining, 0)
      compare(host.scrolls, 1)
    }

    function test_wheelAfterScrolling() {
      flick.contentY = 550
      mouseWheel(host, 30, 100, 0, -120)
      tryCompare(host, "scrolls", 1)
    }
  }
}
