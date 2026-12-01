import QtQuick

ListModel {
  id: root

  property var rows: []
  property string keyField: "id"
  property string sectionField: "day"
  property var byKey: ({})
  property var keys: []
  signal updated()

  onRowsChanged: {
    var next = Object.create(null)
    var wanted = []
    for (var i = 0; i < rows.length; i++) {
      var key = String(rows[i][keyField])
      if (!Object.prototype.hasOwnProperty.call(next, key)) wanted.push(key)
      next[key] = rows[i]
    }
    var current = keys.slice()
    var present = Object.create(null)
    for (var j = current.length - 1; j >= 0; j--) {
      if (!Object.prototype.hasOwnProperty.call(next, current[j])) {
        remove(j)
        current.splice(j, 1)
      } else present[current[j]] = true
    }
    var previous = byKey
    byKey = next
    for (var at = 0; at < wanted.length; at++) {
      var id = wanted[at]
      var section = String(next[id][sectionField] || "")
      if (current[at] !== id) {
        if (present[id]) {
          var from = current.indexOf(id, at + 1)
          move(from, at, 1)
          current.splice(from, 1)
        } else {
          insert(at, { rowKey: id, sectionKey: section })
        }
        current.splice(at, 0, id)
      }
      if (previous[id] && String(previous[id][sectionField] || "") !== section)
        setProperty(at, "sectionKey", section)
    }
    keys = wanted
    updated()
  }
}
