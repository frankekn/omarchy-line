import QtQuick
import QtTest
import "../../../qml" as Line
import "../../../EventLog.js" as EventLog

Item {
  id: harness
  width: 360; height: 240
  property var messages: []
  property int created: 0
  property int destroyed: 0

  Line.RowModel {
    id: rows
    rows: harness.messages
  }

  ListView {
    id: list
    anchors.fill: parent
    model: rows
    cacheBuffer: 2000
    section.property: "sectionKey"
    section.delegate: Text { required property string section; text: section; height: 20 }
    delegate: Text {
      required property string rowKey
      readonly property var modelData: rows.byKey[rowKey] || ({})
      text: modelData.text || ""
      height: 40
      Component.onCompleted: harness.created++
      Component.onDestruction: harness.destroyed++
    }
  }

  TestCase {
    name: "RowModel"
    when: windowShown

    function message(id) {
      return { id: String(id), text: "message " + id, day: "today",
        reactions: [{ type: "NICE", count: 1 }], replyTo: { id: "quote", text: "quoted" } }
    }

    function settle() {
      list.forceLayout()
      waitForRendering(list)
    }

    function init() {
      harness.messages = []
      settle()
      harness.messages = [message(1), message(2), message(3)]
      settle()
      harness.created = 0
      harness.destroyed = 0
    }

    function test_append_preserves_existing_delegates() {
      var first = list.itemAtIndex(0)
      var last = list.itemAtIndex(2)
      harness.messages = EventLog.mergeMessage(harness.messages, message(4), "self")
      settle()
      compare(list.count, 4)
      compare(list.itemAtIndex(0), first)
      compare(list.itemAtIndex(2), last)
      compare(harness.created, 1)
      compare(harness.destroyed, 0)
    }

    function test_reaction_updates_the_row_without_recreating_it() {
      var item = list.itemAtIndex(1)
      harness.messages = EventLog.applyReaction(harness.messages, "2", [{ type: "LOVE", count: 2 }])
      settle()
      compare(list.itemAtIndex(1), item)
      verify(Array.isArray(item.modelData.reactions))
      compare(item.modelData.reactions[0].type, "LOVE")
      compare(item.modelData.replyTo.text, "quoted")
      compare(harness.created, 0)
      compare(harness.destroyed, 0)
    }

    function test_prepend_preserves_existing_delegates() {
      var many = []
      for (var i = 1; i <= 30; i++) many.push(message(i))
      harness.messages = many
      settle()
      list.positionViewAtIndex(12, ListView.Beginning)
      settle()
      var anchor = list.itemAtIndex(12)
      harness.messages = [message(-1), message(0)].concat(harness.messages)
      settle()
      compare(list.itemAtIndex(14), anchor)
      compare(anchor.modelData.id, "13")
    }

    function test_reorder_and_delete_preserve_surviving_delegates() {
      var first = list.itemAtIndex(0)
      var last = list.itemAtIndex(2)
      harness.messages = [harness.messages[2], harness.messages[0]]
      settle()
      compare(list.count, 2)
      compare(list.itemAtIndex(0), last)
      compare(list.itemAtIndex(1), first)
      compare(Object.keys(rows.byKey).sort().join(), "1,3")
      harness.messages = []
      settle()
      compare(list.count, 0)
      compare(Object.keys(rows.byKey).length, 0)
    }

    function test_section_changes_without_recreating_the_row() {
      var item = list.itemAtIndex(1)
      harness.messages = [harness.messages[0], Object.assign({}, harness.messages[1], { day: "tomorrow" }), harness.messages[2]]
      settle()
      compare(list.itemAtIndex(1), item)
      compare(item.ListView.section, "tomorrow")
      compare(harness.created, 0)
      compare(harness.destroyed, 0)
    }

    function test_duplicate_keys_cannot_leave_extra_rows() {
      harness.messages = [message(1), message(2), message(2), message(3), message(4), message(4)]
      settle()
      compare(list.count, 4)
      compare(rows.keys.join(), "1,2,3,4")
      harness.messages = [message(4), message(1)]
      settle()
      compare(list.count, 2)
      compare(list.itemAtIndex(0).modelData.id, "4")
      compare(list.itemAtIndex(1).modelData.id, "1")
    }

    function test_return_to_beginning_after_moves() {
      var many = []
      for (var i = 1; i <= 100; i++) many.push(message(i))
      harness.messages = many
      settle()
      list.positionViewAtIndex(50, ListView.Beginning)
      settle()
      for (var j = 0; j < 5; j++) many.unshift(many.splice(80 + j, 1)[0])
      harness.messages = [message(-1), message(0)].concat(many)
      settle()
      list.positionViewAtBeginning()
      settle()
      verify(list.atYBeginning)
      compare(list.contentY, list.originY)
      verify(list.itemAtIndex(0) !== null)
    }
  }
}
