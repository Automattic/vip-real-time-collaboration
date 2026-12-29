<?php declare(strict_types = 1);

/**
 * Calculates the total prep time from the saved steps each time the block is
 * rendered, using the same rule as the editor.
 *
 * @var array    $attributes Block attributes.
 * @var string   $content    Rendered inner blocks.
 * @var WP_Block $block      Block instance.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit; // Exit if accessed directly.
}

$example_total_minutes = 0;

foreach ( $block->inner_blocks as $example_step ) {
	$example_total_minutes += $example_step->attributes['minutes'];
}
?>
<div <?php echo get_block_wrapper_attributes(); ?>>
	<p>
		<?php esc_html_e( 'Total prep time:', 'example-derived-blocks' ); ?>
		<strong>
			<?php
			echo esc_html(
				sprintf(
					/* translators: %d: number of minutes. */
					_n( '%d minute', '%d minutes', $example_total_minutes, 'example-derived-blocks' ),
					$example_total_minutes
				)
			);
			?>
		</strong>
	</p>
	<ol>
		<?php echo $content; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Rendered inner blocks. ?>
	</ol>
</div>
