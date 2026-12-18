name: Medol Generated System

toolchain:
  editorImage: medol-project:p1
  exporterImage: medol-export:p1
  generatorImage: medol-codegen:p1

generators:
  axon5:
    output: backend
  refine:
    output: console
  operations:
    output: .
  docs:
    enabled: false
    output: .
    mode: requirements
  simulation:
    enabled: false
    output: simulation
    mode: drafts

operations:
  # Configure this only when images are pushed to a registry.
  # registry:
  #   host: registry.internal:5000
  #   scheme: http
  #   namespace: team
  #   insecure: true

workspaceFiles:
  overwrite: false

