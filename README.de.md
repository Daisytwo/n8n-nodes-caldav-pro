# CalDAV Pro für n8n

Mit CalDAV Pro kannst du Termine und Aufgaben verwalten, freie Zeiten über mehrere Kalender suchen und Workflows bei Änderungen starten. Für Kalenderabos gibt es eine eigene, schreibgeschützte ICS-Ressource.

**Datumsangaben wie 04.05.2027 führen ab 4.3.0 zu einem Fehler.** Bisher landeten sie auf einem anderen Tag. Schreibe sie nach ISO 8601, zum Beispiel 2027-05-04 oder 2027-05-04T14:00:00. Der Fehlertext sagt das auch einem KI-Agenten. **Update** schreibt nichts, wenn sich nichts ändern würde, und gibt dann `updated: false` und `unchanged: true` zurück. Eine Anfrage endet nach 60 statt 300 Sekunden, außer du erhöhst **Timeout** in den Zugangsdaten. Neue Nodes haben [Version 3](#node-versionen). Alles Weitere steht in der [Änderungsliste](CHANGELOG.md).

Prüfe vor dem Update die **Zeitzone des Workflows**. Sie gilt für Uhrzeiten ohne UTC-Offset und ohne eigene Zeitzone. So entspricht 14 Uhr in Berlin im Juli 12 Uhr UTC. Gib beim Ändern der Zeitzone oder des Ganztagsstatus Start und Ende an. Beim Lesen eines Flugtermins können Abflug und Ankunft in verschiedenen Zeitzonen liegen.

Gib bei **ganztägigen Terminen** über mehrere Tage als Ende den Tag nach dem letzten Tag an. Ein Urlaub vom 24. bis 26. endet also am 27. Gespeichert wurde das schon immer so, nur die Beschreibung des Feldes war falsch. Prüfe deshalb die Anweisungen deiner KI-Agenten. **Get Many** und **Search** wählen ganztägige Termine jetzt nach dem örtlichen Tag aus.

**Update** liest eine Uhrzeit ohne Offset in der Zeitzone, die am Termin gespeichert ist. Nur wenn der Termin keine hat, gilt die Zeitzone des Workflows. **Create or Update** verwendet immer die Zeitzone des Workflows.

Setze bei Serien das Feld **Timezone**. Gibst du nur einen Offset an, etwa `2027-03-24T10:00:00+01:00`, wird eine neue Serie in der Zeitzone des Workflows gespeichert, wenn diese am Starttag denselben Offset hat. Sonst wird sie in UTC gespeichert, und ihre Ortszeit verschiebt sich bei der Zeitumstellung. Bereits in UTC gespeicherte Serien werden nicht umgestellt. Ändere dafür Start, End und Timezone gemeinsam.

Enthält eine Serie Ausnahmen oder zusätzliche Termine, blockiert die Node Änderungen an Serienbeginn und Wiederholungsregel. Ändere einen einzelnen Termin oder gleiche zuerst die Ausnahmen ab. Den Titel der Serie kannst du weiterhin ändern.

Weitere Details findest du in der [Testübersicht](docs/testing.md), im [englischen Handbuch](README.md) und in der [Galerie](docs/screens.md).

## Node-Versionen

Ein Workflow behält die Version der Node, mit der er gebaut wurde. Sie ist unabhängig von der Paketversion. Füge die Node neu ein, um die neueste zu bekommen.

| Version | Was sich ändert |
| --- | --- |
| 1 | **Get Many**, **Get Next** und **Search** überspringen einen Kalender, der ausfällt. |
| 2 | Sie melden ihn zusätzlich als Warnung im Ergebnis. |
| 3 | **Event URL muss zum gewählten Kalender gehören.** Kommen die Termine aus mehreren Kalendern, trage bei Calendar den Ausdruck `{{ $json.calendarUrl }}` ein. Sind **Event URL** und **Event UID** ausgefüllt, müssen beide denselben Termin meinen. Fügst du **Attendees** oder **Reminders** hinzu und lässt das Feld leer, entfernt Update alle Einträge. |

## Installation

Öffne in n8n **Settings → Community Nodes → Install** und gib `n8n-nodes-caldav-pro` ein.

Wenn du das Paket auf einer selbst gehosteten Instanz manuell installierst, verwende das Benutzerkonto, unter dem n8n läuft.

```bash
mkdir -p ~/.n8n/nodes
cd ~/.n8n/nodes
npm install --omit=dev n8n-nodes-caldav-pro@4.3.1
```

Starte n8n nach der manuellen Installation neu. Probiere Änderungen zuerst mit **Dry Run** in einem Testkalender aus.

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
| Event | Termine suchen, lesen, anlegen, aktualisieren, verschieben, kopieren, löschen, importieren und exportieren, Teilnehmer einladen |
| Availability | Verfügbarkeit prüfen, Konflikte auflisten, belegte Zeiträume zusammenfassen und freie Termine finden |
| Task | Einzelne VTODO-Aufgaben mit Fälligkeit, Beschreibung und Priorität erstellen, auflisten, ändern, abschließen und löschen |
| ICS Feed | Externe Abonnements mit dem separaten Zugang **ICS Feed API** durchsuchen |
| CalDAV Trigger | Auf Änderungen, bevorstehende Startzeiten und bevorstehende Endzeiten reagieren |

## Kalendereinladungen aus IMAP prüfen

Installiere [CalDAV Pro 4.3.1](https://www.npmjs.com/package/n8n-nodes-caldav-pro) und [IMAP Agent 1.0.2](https://www.npmjs.com/package/n8n-nodes-imap-agent) oder neuere Versionen über npm.

1. Importiere die [IMAP-Vorlage](https://github.com/Daisytwo/n8n-nodes-imap-ai/blob/main/examples/calendar.json) in einer Testinstanz. Richte IMAP, CalDAV und SMTP ein. Verwende feste eigene Adressen für die Freigabe. Wähle für beide Kalenderschritte denselben Zugang und Zielkalender.
2. **Prepare CalDAV Sync** gruppiert die Einladung und ihre Serienausnahmen nach UID. **Event → Preview Invitation** prüft alle sichtbaren Kalender. Du siehst Änderungen, Überschneidungen und die bisherige Version. Bei unvollständigen Abfragen wird nichts geschrieben.
3. Prüfe Absender, Organisator und Zeitangaben. Die in der Einladung genannte Adresse beweist keine Identität. Verknüpfe **Approved** ausschließlich mit der Antwort des Prüfers. Übernimm `reviewId` und `invitationIcs` aus genau dieser Vorschau.
4. Aktiviere zum Testen **Dry Run** bei **Apply Invitation**. Auch mit Freigabe bleibt der Kalender dabei unverändert. Ohne Testmodus prüft die Node den Kalender erneut und speichert nur den geprüften Stand. **Return Full Event** liest nach dem Schreiben den gespeicherten Termin zurück.

Der Abgleich bearbeitet nur verwaltete Kopien mit passender UID und Organisatoradresse. Er verschickt keine Antworten an Teilnehmer. Bei einer Absage für eine Wiederholung bleibt die Serie erhalten. Für das Löschen des gesamten Kalendereintrags ist **Allow Delete** erforderlich, bei Serien zusätzlich **Entire Series**. Die IMAP-Vorlage erlaubt diese Aktionen nach Freigabe. Sie überspringt Überschneidungen und doppelte UIDs in mehreren Kalendern.

Die Konfliktprüfung für tägliche, wöchentliche, monatliche und jährliche Serien umfasst 366 Tage ab dem ersten Termin oder dem heutigen UTC-Tag, falls die Serie bereits begonnen hat. Geänderte Einzeltermine werden am neuen Zeitpunkt geprüft. Hochfrequente Regeln und Änderungen ab einem Stichtag mit THISANDFUTURE erfordern eine manuelle Prüfung.

## Datum und Zeitzone

Gib ein Datum nach ISO 8601 an, zum Beispiel `2027-05-04`, `2027-05-04T14:00:00` oder `2027-05-04T14:00:00+02:00`. Schreibweisen wie `04.05.2027` lehnt die Node ab, weil sie sich nicht eindeutig lesen lassen. Dasselbe gilt für Tage, die es nicht gibt. Der Ausdruck `{{ DateTime.fromFormat($json.datum, 'dd.MM.yyyy HH:mm').toISO() }}` wandelt ein deutsches Datum um.

Steht eine Uhrzeit ohne Zeitzone im Kalender, gilt die Zeitzone, die der Kalender nennt, sonst die des Workflows. Die Zeitzone des Rechners, auf dem n8n läuft, spielt keine Rolle.

## Teilnehmer einladen

Teilnehmer einzutragen benachrichtigt noch niemanden. Füge unter **Additional Fields** das Feld **Send Invitations** hinzu und schalte es ein. Die E-Mails verschickt der Server, er muss das also können, wie zum Beispiel Nextcloud. Absender ist die Adresse, die der Server für dein Konto nennt. Nennt er keine, trage deine bei **Organizer Email** ein.

| Send Invitations | Was passiert |
| --- | --- |
| Eingeschaltet | Der Server lädt neue Teilnehmer ein und teilt den anderen Änderungen mit. |
| Hinzugefügt und ausgeschaltet | Die Node bittet den Server, niemanden zu benachrichtigen. |
| Nicht hinzugefügt | Der Server entscheidet. Meist benachrichtigt er Teilnehmer nur bei Terminen, die schon einen Organisator haben. |

Löschst du eine Besprechung, die du organisierst, bekommen alle eine Absage. Bei **Move**, **Duplicate** und **Import ICS** bittet die Node den Server, niemanden zu benachrichtigen. Nextcloud und sabre/dav halten sich daran. Von anderen Servern verlangt der Standard das nicht. Wer zugesagt hat, steht nach dem Lesen in `attendeeDetails`.

## Schreibvorgänge prüfen

- **Dry Run** prüft die geplante Änderung und liest bei Bedarf den Kalender. Er sendet weder PUT, MOVE noch DELETE. Er kann die Annahme durch den Server nicht vorhersagen.
- **Create or Update** braucht eine stabile UID. Verwende die unveränderliche ID des Quellsystems. Eine erneute Ausführung aktualisiert denselben Termin. Bei mehreren exakten Treffern oder fehlendem starkem ETag bricht die Aktualisierung ab.
- **Duplicate Handling** bezieht sich auf die UID. Gib sie bei Create unter **Additional Fields → UID** ein. Bei Import ICS stammt sie aus der Datei. **Allow** erlaubt neue UIDs und überschreibt niemals ein vorhandenes Ziel. **Skip** gibt bei einem Treffer kein Element zurück. **Return Existing Event** gibt den gefundenen Termin zurück.
- **Update** schreibt nur, wenn sich etwas ändert. Sonst meldet es `updated: false` und `unchanged: true`.
- **Require Strong ETag** bricht ab, wenn der Server kein starkes ETag liefert. Ohne ETag merkt er nicht, wenn jemand den Termin gleichzeitig ändert.
- **Return Full Event** liest den gespeicherten Termin erneut. Bei `WRITE_SUCCEEDED_READBACK_FAILED` ist die Änderung bereits erfolgt. Prüfe den Termin per Get, bevor du den Vorgang wiederholst.
- **Occurrence** erwartet die ursprüngliche `recurrenceId`. Beim Verschieben einer einzelnen Wiederholung entsteht im Ziel ein eigenständiger Termin mit neuer UID. Die Quelle erhält eine Ausnahme. **Entire Series** bestätigt eine Änderung an allen Wiederholungen. Wähle genau einen der beiden Wege.
- **Move** lässt den Server verschieben, der Termin bleibt dabei unverändert. Kann der Server das nicht, legt die Node eine Kopie an und löscht das Original. In beiden Fällen bittet sie den Server, niemanden zu benachrichtigen. Wird das Löschen abgelehnt, entfernt sie die Kopie wieder, außer jemand hat sie inzwischen geändert.
- **Respond** aktualisiert den Teilnahmestatus einer bestehenden Adresse. Der Server entscheidet über die Zustellung einer Antwort. **Attachment URLs** setzt HTTPS-Verweise. Ein Dateiupload ist nicht enthalten.
- **Import ICS** speichert alle Termine einer Datei und gibt für jeden ein Element zurück. Aufgaben in der Datei werden übergangen. Einladungen gehören zu **Preview Invitation**. Schlägt ein Termin fehl, steht im Fehler, wie viele davor gespeichert sind. Wiederhole den Import dann mit **Skip** oder **Update Existing Event** bei **Duplicate Handling**. Die Aktualisierung ersetzt das gesamte Objekt.

## Abfragen und Ausfälle

Bei neuen Nodes ist **Continue with Warning** für mehrere Kalender voreingestellt. Ältere Nodes behalten **Skip Calendar**. **Stop Workflow** bricht bei einem Fehler ab. Scheitern alle Kalender, entsteht immer ein Fehler. Fehlgeschlagene Einzelabfragen werden ebenfalls als Fehler gemeldet.

**Summarize Results** liefert ein Element mit `events`, `complete`, `warnings` und `truncated`. Das funktioniert auch bei null Treffern. Im Einzelmodus steht die Warnung in `calendarReport`. Fehlen Kalender bei einer Verfügbarkeitsabfrage, enthält das Ergebnis keine Terminvorschläge und `available` ist bei Check, Conflicts und Slots gleich `null`.

Eine Serie wird bis zu 10.000 Terminen pro Abfrage aufgelöst. Darüber hinaus meldet die Node `RECURRENCE_LIMIT_REACHED` als Warnung. Verfügbarkeitsabfragen und ICS-Feeds brechen dann mit einem Fehler ab.

Gibt der Server nur einen Teil der Termine zurück, steht `RESULT_INCOMPLETE` in der Warnung. Verfügbarkeitsabfragen brechen dann ab. Ein kürzerer Zeitraum hilft.

Nextcloud und andere Server auf Basis von sabre/dav finden bei der Suche nach einem Zeitraum die meisten Termine einer Serie nicht, wenn sie eine Wiederholungsregel und Zusatztermine (RDATE) zugleich hat. Ältere Versionen wie Nextcloud 32 übersehen auch die Zusatztermine einer Serie ohne Regel. iCloud findet Zusatztermine bei dieser Suche gar nicht. Die Node kann das nicht erkennen, eine solche Zeit kann also frei aussehen. Nur wenige Kalender-Apps legen solche Serien an. Zusatztermine mit eigener Länge lehnt Nextcloud 35 mit Fehler 500 ab.

Puffer erweitern belegte Zeiten vor und nach jedem Termin. Abgesagte Termine werden ignoriert. Transparente und ganztägige Termine sind konfigurierbar. Feiertage kannst du als zusätzliche Kalender einbeziehen oder bei der Terminsuche unter **Exclude Holidays** als kommagetrennte lokale Daten im Format YYYY-MM-DD angeben.

## Verbindung einstellen

Im Zugang **CalDAV API** legt **Timeout (Seconds)** fest, wie lange die Node auf eine Antwort wartet. Voreingestellt sind 60 Sekunden, beim Trigger höchstens 35. **Ignore SSL Issues (Insecure)** nimmt auch ein Zertifikat an, dem n8n nicht vertraut. Schalte das nur für einen eigenen Server mit selbst signiertem Zertifikat ein.

Trage für iCloud `https://caldav.icloud.com/` ein. Dort hat jedes Konto einen eigenen Server, zum Beispiel `p42-caldav.icloud.com`. Die Node nimmt diese Adressen an und sendet dein Passwort an keinen anderen Server.

## Trigger einrichten

Wähle einen Kalender und das gewünschte Ereignis. Der erste reguläre Durchlauf speichert den Ausgangszustand. Er kommt meist mit zwei Anfragen aus, egal wie viele Termine es gibt. Listet der Server nur einen Teil des Kalenders auf, bricht der Durchlauf mit einem Fehler ab, denn die fehlenden Termine sähen gelöscht aus. **Emit Existing Events** kann vorhandene Termine als neu melden. Im manuellen Test zeigt der Trigger eine Vorschau mit bis zu zehn Terminen. Die Vorschau verändert den gespeicherten Stand nicht.

Der Trigger ruft bis zu 100 Änderungen pro Anfrage ab. Fehlen Daten oder unterstützt der Server diese Sammelabfrage nicht, lädt die Node Termine einzeln. Bei einem unlesbaren Eintrag protokolliert sie eine Warnung und prüft ihn bei einer Änderung des ETags erneut. Verweigert der Server einen einzelnen Termin (403, 404 oder 410), erscheint eine Warnung, die übrigen Änderungen werden trotzdem gemeldet, und die Node fragt den Termin bei jeder Abfrage erneut an. Im Log steht nur der Dateiname, nicht die vollständige URL.

Für **Event Starts Soon** und **Event Ends Soon** sollte das Abfrageintervall kürzer als der Vorlauf sein. Die Node unterscheidet Wiederholungen anhand ihrer ursprünglichen Kennung. Ein längerer Ausfall kann eine Erinnerung verhindern. Änderungen an einer Serie werden auf Ebene der Kalenderdatei gemeldet. Die Triggerzustände werden pro Node im Workflow gespeichert.

## Beispiele und Umstieg

Die [sechs Beispiele](examples/) sind inaktiv und enthalten keine Zugangsdaten. Wähle in n8n **Import from File**, verbinde deine Zugänge und kontrolliere Kalender und Zeitzone. Die schreibenden Beispiele starten im Vorschaumodus.

Bei einem Wechsel von 3.5.2 solltest du besonders die Fehlerpfade von Mehrkalenderabfragen und das Verschieben von Serien testen.
