<?php declare(strict_types = 1);

namespace VIPRealTimeCollaboration\Tests\Integration;

// Require composer dependencies.
require_once __DIR__ . '/../../vendor/autoload.php';

// Set the tests directory.
$_wp_tests_dir = (string) getenv( 'WP_TESTS_DIR' );
$_tests_dir = $_wp_tests_dir ? $_wp_tests_dir : (string) getenv( 'WP_PHPUNIT__DIR' );
if ( ! $_tests_dir ) {
	$_tests_dir = rtrim( sys_get_temp_dir(), '/\\' ) . '/wordpress-tests-lib';
}

// Check that tests are installed.
if ( ! file_exists( "{$_tests_dir}/includes/functions.php" ) ) {
	/** @psalm-suppress TaintedHtml, TaintedTextWithQuotes -- CLI output; the path comes from the test environment. */
	// phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped
	echo "Could not find {$_tests_dir}/includes/functions.php. Please run bin/install-wp-tests.sh." . PHP_EOL;
	exit( 1 );
}

// Forward custom PHPUnit Polyfills configuration to PHPUnit bootstrap file.
$_phpunit_polyfills_path = getenv( 'WP_TESTS_PHPUNIT_POLYFILLS_PATH' );
if ( false !== $_phpunit_polyfills_path ) {
	define( 'WP_TESTS_PHPUNIT_POLYFILLS_PATH', $_phpunit_polyfills_path );
}

// Give access to required functions/classes.
/** @psalm-suppress UnresolvableInclude, TaintedInclude -- The path comes from the test environment. */
require_once "{$_tests_dir}/includes/functions.php";
require_once __DIR__ . '/../../vendor/yoast/wp-test-utils/src/WPIntegration/bootstrap-functions.php';

// Define WebSocket constants for testing.
define( 'VIP_RTC_WS_URL', 'ws://localhost:1234/_ws' );
define( 'VIP_RTC_WS_AUTH_SECRET', 'vip_rtc_ws_auth_secret' );

// Manually load the plugin being tested.
tests_add_filter( 'muplugins_loaded', function (): void {
	require __DIR__ . '/../../vip-real-time-collaboration.php';
} );

// Start up the WP testing environment.
/** @psalm-suppress UnresolvableInclude, TaintedInclude -- The path comes from the test environment. */
require "{$_tests_dir}/includes/bootstrap.php";
