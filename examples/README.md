# Beispiele für CalDAV Pro

Die JSON-Dateien können einzeln in n8n importiert werden. Alle Workflows sind inaktiv. Sie verwenden die Paketnamen der Community Node und die Workflow-Zeitzone Europe/Berlin.

| Workflow | Einrichtung und Ergebnis |
| --- | --- |
| [Freie Termine](find-free-slots.json) | CalDAV-Zugang wählen. Sucht drei freie Vormittagstermine in der nächsten Woche. |
| [Tagesübersicht](daily-calendar-summary.json) | CalDAV-Zugang wählen. Der Zeitplan erstellt um 7 Uhr einen Text mit allen heutigen Terminen. |
| [Erinnerung](appointment-reminder.json) | Im Trigger einen Kalender wählen. Das Ergebnis ist ein Nachrichtentext für eine nachgelagerte Node. |
| [Kalenderassistent](ai-calendar-assistant.json) | Chatmodell und CalDAV-Zugänge verbinden. Die zwei Werkzeuge lesen Termine und freie Zeiten. Der Modellanbieter erhält die zurückgegebenen Daten. |
| [E-Mail mit ICS-Anhang](email-to-calendar.json) | Ein separates IMAP-Testpostfach und einen Standardkalender einrichten. Die Vorschau liest ICS-Anhänge ohne METHOD. Das Beispiel lässt den Lesestatus unverändert. |
| [Kalender übertragen](calendar-sync.json) | Verschiedene Quell- und Zielkalender wählen. Die Vorschau kopiert den laufenden Monat in eine Richtung. Bei deaktivierter Vorschau werden ganze Serien und vorhandene Objekte mit gleicher UID ersetzt. Löschungen werden nicht übertragen. |

Die Beispiele versenden keine Nachrichten. Prüfe die Ergebnisse der Vorschau vor der ersten echten Änderung in einem Testkalender.
