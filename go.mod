module github.com/MoeForge/moejs-wasm

go 1.27.3

require (
	github.com/MoeForge/moejs v0.0.0
	google.golang.org/protobuf v1.36.12
)

require github.com/MoeForge/moego v0.1.0-alpha.3 // indirect

replace github.com/MoeForge/moejs => ./external/moejs
