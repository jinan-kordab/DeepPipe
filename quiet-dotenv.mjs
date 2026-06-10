// DeepPipe — Document Ingestion & AI Search Pipeline - Copyright © Jinan Kordab 2026
// Silences the transitive `dotenv` startup tips (printed by the `natural`
// dependency inside @kordabjinan/deeppipe). Import this FIRST, before importing
// the engine, so the flag is set before dotenv evaluates.
process.env.DOTENV_CONFIG_QUIET = 'true';
