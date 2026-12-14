# Variable-assignment JSON numbers

The JSON literal editor now rejects a newly edited number only when converting it to the JSON save payload would change its decimal value, including overflow or underflow. The field keeps the draft and last valid value, and explains that exact numeric identifiers can be written in double quotes. It never silently converts a number to a string.

Ordinary decimals, scientific notation, exactly round-trippable large values, nested arrays, booleans, null and quoted numeric strings retain their existing behavior. Saved configurations without a raw editor draft keep their existing mapping path; already rounded values cannot be reconstructed. Source-variable execution is unchanged, and an unfinished fixed JSON draft remains visible when switching modes as before.

This is a frontend save-boundary check, not arbitrary-precision arithmetic or a change to the workflow API/runtime. Component regression uses the actual editor, Pinia and controlled definition responses; it does not establish real browser or backend execution.
