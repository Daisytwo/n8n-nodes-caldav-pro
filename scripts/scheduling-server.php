<?php

// A CalDAV server that sends invitations, for scripts/scheduling.sh. It consists of the
// parts of sabre/dav that Nextcloud is built on. What it would send by email ends up in a file.

declare(strict_types=1);

use Sabre\CalDAV;
use Sabre\DAV;
use Sabre\DAVACL;
use Sabre\VObject\ITip\Message;

error_reporting(E_ALL & ~E_DEPRECATED);
date_default_timezone_set('UTC');
$vendor = getenv('SABRE_VENDOR');
$data = getenv('SABRE_DATA');
require "$vendor/autoload.php";

$pdo = new PDO("sqlite:$data/db.sqlite");
$pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);

// Called once on the command line to create the database with its two accounts.
if (PHP_SAPI === 'cli') {
    foreach (['calendars', 'principals', 'propertystorage'] as $table) {
        $pdo->exec(file_get_contents("$vendor/sabre/dav/examples/sql/sqlite.$table.sql"));
    }
    $pdo->exec('DELETE FROM principals');
    $add = $pdo->prepare('INSERT INTO principals (uri, email, displayname) VALUES (?, ?, ?)');
    foreach (['owner', 'guest'] as $name) {
        $add->execute(["principals/$name", "$name@example.test", ucfirst($name)]);
        foreach (['read', 'write'] as $access) {
            $add->execute(["principals/$name/calendar-proxy-$access", null, null]);
        }
    }
    exit;
}

/** Stands in for the mail server. People with an account are reached without it. */
class MailLog extends DAV\ServerPlugin
{
    public function __construct(private string $file)
    {
    }

    public function initialize(DAV\Server $server): void
    {
        $server->on('schedule', [$this, 'schedule'], 120);
    }

    public function schedule(Message $message): void
    {
        // 1.2 means that it already is in the other person's calendar. Like the plugin of
        // sabre/dav that sends emails, this one stays quiet if nothing important changed.
        if (str_starts_with((string) $message->scheduleStatus, '1.2') || !$message->significantChange) {
            return;
        }
        $line = [$message->method, $message->sender, $message->recipient];
        file_put_contents($this->file, json_encode($line, JSON_UNESCAPED_SLASHES) . "\n", FILE_APPEND);
        $message->scheduleStatus = '1.1;Sent';
    }
}

$password = getenv('TEST_DAV_PASSWORD');
$principals = new DAVACL\PrincipalBackend\PDO($pdo);
$server = new DAV\Server([
    new CalDAV\Principal\Collection($principals),
    new CalDAV\CalendarRoot($principals, new CalDAV\Backend\PDO($pdo)),
]);
$server->setBaseUri('/dav/');
$server->addPlugin(new DAV\Auth\Plugin(
    new DAV\Auth\Backend\BasicCallBack(fn ($user, $given) => $given === $password)
));
$server->addPlugin(new DAVACL\Plugin());
$server->addPlugin(new CalDAV\Plugin());
$server->addPlugin(new DAV\Sync\Plugin());
$server->addPlugin(new CalDAV\Schedule\Plugin());
$server->addPlugin(new MailLog("$data/mail.log"));
$server->start();
