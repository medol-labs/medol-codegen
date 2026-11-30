import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.module.kotlin.KotlinModule;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;
import org.h2.jdbcx.JdbcDataSource;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;
import tech.medo.documents.domain.types.ExtractionRequest;
import tech.medo.documents.extract.ExtractInput;
import tech.medo.documents.extract.ExtractResult;
import tech.medo.documents.infrastructure.secondary.extract.routing.ExtractServiceRouter;
import tech.medo.shared.infrastructure.ai.AiIntegrationAdapter;

class AiAdapterSmoke {
    private static final UUID MODEL = UUID.fromString("00000000-0000-0000-0000-000000000001");
    private static final UUID AGENT = UUID.fromString("00000000-0000-0000-0000-000000000002");
    private static final UUID UNKNOWN = UUID.fromString("00000000-0000-0000-0000-000000000003");

    public static void main(String[] args) throws Exception {
        var database = new JdbcDataSource();
        database.setURL("jdbc:h2:file:" + args[1] + ";MODE=PostgreSQL");
        var mapper = new ObjectMapper().registerModule(new KotlinModule.Builder().build());
        var env = new StandardEnvironment();
        env.getPropertySources().addFirst(new MapPropertySource("fixture", Map.of("TEST_AI_TOKEN", "upstream-test")));
        var agent = Map.of("kind", "externalAgent", "endpoint", args[0], "tokenEnv", "TEST_AI_TOKEN");
        if (args[3].equals("dispatch")) {
            try (var connection = database.getConnection(); var statement = connection.createStatement()) {
                statement.execute(Files.readString(Path.of(args[2])));
            }
            var model = Map.of("kind", "model", "endpoint", args[0] + "/model", "tokenEnv", "TEST_AI_TOKEN",
                "model", "test-model", "instructions", "Return a JSON object.");
            var port = port(mapper, database, env, model);
            assertOutput(port, MODEL, "MODEL-1");
            assertOutput(port, MODEL, "MODEL-1");
            try {
                port.execute(new ExtractInput(MODEL, new ExtractionRequest("changed")));
                throw new AssertionError("Changed input reused an invocation ID");
            } catch (IllegalStateException error) {
                if (!error.getMessage().contains("different input")) throw error;
            }
            var agentPort = port(mapper, database, env, agent);
            assertUnresolved(agentPort, AGENT);
            assertUnresolved(agentPort, UNKNOWN);
        } else {
            var agentPort = port(mapper, database, env, agent);
            assertOutput(agentPort, AGENT, "AGENT-1");
            assertOutput(agentPort, AGENT, "AGENT-1");
            assertUnresolved(agentPort, UNKNOWN);
        }
    }

    private static ExtractServiceRouter port(ObjectMapper mapper, JdbcDataSource db, StandardEnvironment env,
        Map<String, String> route) throws Exception {
        var config = mapper.writeValueAsString(Map.of("ExtractDocumentFields@v1", route));
        return new ExtractServiceRouter(new AiIntegrationAdapter(mapper, db, config, env));
    }

    private static ExtractInput input(UUID id) {
        return new ExtractInput(id, new ExtractionRequest("test-document"));
    }

    private static void assertOutput(ExtractServiceRouter port, UUID id, String expected) {
        var result = (ExtractResult.Succeeded) port.execute(input(id));
        if (!result.getDocumentNumber().equals(expected)) throw new AssertionError("Wrong port result");
    }

    private static void assertUnresolved(ExtractServiceRouter port, UUID id) {
        if (!(port.execute(input(id)) instanceof ExtractResult.Deferred)) {
            throw new AssertionError("Unresolved execution returned a terminal result");
        }
    }
}
