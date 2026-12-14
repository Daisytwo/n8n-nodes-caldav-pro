# CalDAV Pro für n8n

Mit CalDAV Pro kannst du Termine und Aufgaben verwalten, freie Zeiten über mehrere Kalender suchen und Workflows bei Änderungen starten. Für Kalenderabos gibt es eine eigene, schreibgeschützte ICS-Ressource.

**Version 4.1.0-rc.1** ist eine Vorabversion. Teste sie zuerst in einer separaten n8n-Instanz mit zwei Testkalendern. Die Anbieterprüfungen stehen [in der Testübersicht](docs/testing.md). Weitere Details findest du im [englischen Handbuch](README.md) und in der [Galerie](docs/screens.md).

## Installation aus dem Testpaket

Bei einer selbst gehosteten Instanz mit persistentem n8n-Datenverzeichnis kannst du das Paket im Verzeichnis der Community Nodes installieren. Ersetze den Pfad durch den Speicherort der TGZ-Datei. Nutze dasselbe Benutzerkonto, unter dem n8n läuft.

```bash
mkdir -p ~/.n8n/nodes
cd ~/.n8n/nodes
npm install --omit=dev /pfad/n8n-nodes-caldav-pro-4.1.0-rc.1.tgz
```

Starte die Testinstanz danach neu. Für eine Installation aus dem Quellcode brauchst du Node.js 22 oder 24. Führe im Projektordner `npm ci`, `npm run build` und `npm pack` aus.

## Erste Abfrage

1. Lege in n8n einen Zugang vom Typ **CalDAV API** an. Gib Serveradresse, Benutzernamen und Passwort ein. Bei Infomaniak benötigst du den kurzen CalDAV-Benutzernamen und bei aktiver Zwei-Faktor-Anmeldung ein App-Passwort.
2. Wähle **Calendar → Get Many**. Prüfe, ob die erwarteten Kalender erscheinen. Ein Schloss kennzeichnet Kalender ohne gemeldetes Schreibrecht.
3. Probiere **Availability → Find Free Slots** mit einem ausgewählten Kalender und **Next Week** aus. Unter **Additional Calendar Names or IDs** kannst du weitere Kalender hinzufügen. **All Calendars** fragt alle sichtbaren Kalender des Zugangs ab.
4. Stelle **Timezone** auf `Europe/Berlin`, die Arbeitszeit auf 08:00 bis 12:00 Uhr, die Dauer auf 60 und das Raster auf 15 Minuten. Die Suchergebnisse sind Alternativen und dürfen sich überschneiden.
5. Prüfe `complete`, bevor du eine Buchung anbietest. Verwende für die Anzeige `startLocal` und `endLocal`. Prüfe vor dem Anlegen die Verfügbarkeit erneut. Eine Abfrage reserviert keine Zeit.

![Freie Zeiten und Ergebnis in n8n](docs/screens/slots-result.png)

## Funktionen

| Ressource | Einsatz |
| --- | --- |
| Calendar | Kalender auflisten und Schreibrechte prüfen |
| Event | Termine suchen, lesen, anlegen, aktualisieren, verschieben, kopieren, löschen, importieren und exportieren |
| Availability | Verfügbarkeit prüfen, Konflikte auflisten, belegte Zeiträume zusammenfassen und freie Termine finden |
| Task | Einzelne VTODO-Aufgaben erstellen, auflisten, ändern, abschließen und löschen |
| ICS Feed | Externe Abonnements mit dem separaten Zugang **ICS Feed API** durchsuchen |
| CalDAV Trigger | Auf Änderungen, bevorstehende Startzeiten und bevorstehende Endzeiten reagieren |

## Schreibvorgänge prüfen

- **Dry Run** prüft die geplante Änderung und liest bei Bedarf den Kalender. Er sendet weder PUT noch DELETE. Er kann die Annahme durch den Server nicht vorhersagen.
- **Create or Update** braucht eine stabile UID. Verwende die unveränderliche ID des Quellsystems. Eine erneute Ausführung aktualisiert denselben Termin. Bei mehreren exakten Treffern oder fehlendem starkem ETag bricht die Aktualisierung ab.
- **Duplicate Handling** bezieht sich auf die UID. Gib sie bei Create unter **Additional Fields → UID** ein. Bei Import ICS stammt sie aus der Datei. **Allow** erlaubt neue UIDs und überschreibt niemals ein vorhandenes Ziel. **Skip** gibt bei einem Treffer kein Element zurück. **Return Existing Event** gibt den gefundenen Termin zurück.
- **Return Full Event** liest den gespeicherten Termin erneut. Bei `WRITE_SUCCEEDED_READBACK_FAILED` ist die Änderung bereits erfolgt. Prüfe den Termin per Get, bevor du den Vorgang wiederholst.
- **Occurrence** erwartet die ursprüngliche `recurrenceId`. Beim Verschieben einer einzelnen Wiederholung entsteht im Ziel ein eigenständiger Termin mit neuer UID. Die Quelle erhält eine Ausnahme. **Entire Series** bestätigt eine Änderung an allen Wiederholungen. Wähle genau einen der beiden Wege.
- **Move** erstellt zuerst das Ziel. Wenn der zweite Schreibschritt fehlschlägt, prüfe Quelle und Ziel manuell, bevor du erneut verschiebst.
- **Respond** aktualisiert den Teilnahmestatus einer bestehenden Adresse. Der Server entscheidet über die Zustellung einer Antwort. **Attachment URLs** setzt HTTPS-Verweise. Ein Dateiupload ist nicht enthalten.
- **Import ICS** verarbeitet pro Eingabeelement ein Kalenderobjekt mit einem Termin oder einer Serie. Einladungen mit METHOD und Dateien mit mehreren unabhängigen UIDs werden abgelehnt. Die Aktualisierung beim Import ersetzt das gesamte Objekt.

## Abfragen und Ausfälle

Bei neuen Nodes ist **Continue with Warning** für mehrere Kalender voreingestellt. Ältere Nodes behalten **Skip Calendar**. **Stop Workflow** bricht bei einem Fehler ab. Scheitern alle Kalender, entsteht immer ein Fehler. Fehlgeschlagene Einzelabfragen werden ebenfalls als Fehler gemeldet.

**Summarize Results** liefert ein Element mit `events`, `complete`, `warnings` und `truncated`. Das funktioniert auch bei null Treffern. Im Einzelmodus steht die Warnung in `calendarReport`. Fehlen Kalender bei einer Verfügbarkeitsabfrage, enthält das Ergebnis keine Terminvorschläge und `available` ist bei Check, Conflicts und Slots gleich `null`.

Puffer erweitern belegte Zeiten vor und nach jedem Termin. Abgesagte Termine werden ignoriert. Transparente und ganztägige Termine sind konfigurierbar. Feiertage kannst du als zusätzliche Kalender einbeziehen oder bei der Terminsuche unter **Exclude Holidays** als kommagetrennte lokale Daten im Format YYYY-MM-DD angeben.

## Trigger einrichten

Wähle einen Kalender und das gewünschte Ereignis. Der erste reguläre Durchlauf speichert den Ausgangszustand. **Emit Existing Events** kann vorhandene Termine als neu melden. Im manuellen Test zeigt der Trigger eine Vorschau. Die Vorschau verändert den gespeicherten Stand nicht.

Für **Event Starts Soon** und **Event Ends Soon** sollte das Abfrageintervall kürzer als der Vorlauf sein. Die Node unterscheidet Wiederholungen anhand ihrer ursprünglichen Kennung. Ein längerer Ausfall kann eine Erinnerung verhindern. Änderungen an einer Serie werden auf Ebene der Kalenderdatei gemeldet. Die Triggerzustände werden pro Node im Workflow gespeichert.

## Beispiele und Umstieg

Die [sechs Beispiele](examples/) sind inaktiv und enthalten keine Zugangsdaten. Wähle in n8n **Import from File**, verbinde deine Zugänge und kontrolliere Kalender und Zeitzone. Die schreibenden Beispiele starten im Vorschaumodus.

Bei einem Wechsel von 3.5.2 solltest du besonders die Fehlerpfade von Mehrkalenderabfragen und das Verschieben von Serien testen. Die ursprüngliche Aktion bleibt als Node-Version 1 verfügbar. Für neue Nodes gilt Version 2. Die Versionsnummer der Node ist unabhängig von der Paketversion.
